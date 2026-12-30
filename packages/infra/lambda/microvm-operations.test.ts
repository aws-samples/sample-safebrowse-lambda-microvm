// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CreateMicrovmAuthTokenCommand,
  GetMicrovmCommand,
  LambdaMicrovmsClient,
  RunMicrovmCommand,
  TerminateMicrovmCommand,
} from "@aws-sdk/client-lambda-microvms";

import {
  AUTH_TOKEN_TTL_MINUTES,
  MICROVM_AUTH_ALLOWED_PORTS,
  ON_DEMAND_AUTH_TOKEN_REF,
  createAuthTokenMinter,
  createMicroVmOperations,
  summarizeAuthTokenResponse,
} from "./microvm-operations.js";
import { readMicroVmLaunchConfig } from "./env.js";

const SECRET_JWE = "eyJhbGciOi.SECRET-JWE-VALUE.do-not-log";

describe("MICROVM_AUTH_ALLOWED_PORTS", () => {
  it("restricts auth tokens to port 3000 only", () => {
    expect(MICROVM_AUTH_ALLOWED_PORTS).toEqual([{ port: 3000 }]);
  });
});

describe("MicroVM credentials never reach logs", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("summarizeAuthTokenResponse drops header values", () => {
    const summary = summarizeAuthTokenResponse("mvm-1", {
      authToken: { "X-aws-proxy-auth": SECRET_JWE },
    });
    expect(JSON.stringify(summary)).not.toContain(SECRET_JWE);
    expect(summary).toEqual({
      microvmId: "mvm-1",
      headerNames: ["X-aws-proxy-auth"],
      hasProxyAuth: true,
    });
  });

  it("runMicroVm + createMicroVmAuthToken do not log the JWE", async () => {
    const sendSpy = vi.spyOn(LambdaMicrovmsClient.prototype, "send").mockImplementation(
      (async (command: unknown) => {
        if (command instanceof RunMicrovmCommand) {
          return { microvmId: "mvm-1", endpoint: "mvm-1.example.aws", state: "PENDING" };
        }
        if (command instanceof GetMicrovmCommand) {
          return { state: "RUNNING" };
        }
        if (command instanceof CreateMicrovmAuthTokenCommand) {
          return { authToken: { "X-aws-proxy-auth": SECRET_JWE } };
        }
        throw new Error("unexpected command");
      }) as never,
    );
    const lines: string[] = [];
    const capture = (...args: unknown[]) => {
      lines.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
    };
    vi.spyOn(console, "log").mockImplementation(capture);
    vi.spyOn(console, "error").mockImplementation(capture);

    const ops = createMicroVmOperations(
      readMicroVmLaunchConfig({ MICROVM_IMAGE_REF: "arn:aws:lambda:us-east-1:111122223333:microvm-image:img" }),
    );
    const vm = await ops.runMicroVm({ sessionId: "s1", userId: "u1", launchRegion: "us-east-1" });
    const auth = await ops.createMicroVmAuthToken({
      sessionId: "s1",
      microVmId: vm.microVmId,
      microVmEndpoint: vm.microVmEndpoint,
      launchRegion: "us-east-1",
      expiresAt: 0,
    });

    // Nothing secret is returned for persistence; no token is minted here.
    expect(auth.authTokenRef).toBe(ON_DEMAND_AUTH_TOKEN_REF);
    expect(sendSpy.mock.calls.some(([c]) => c instanceof CreateMicrovmAuthTokenCommand)).toBe(false);
    // MicroVM lifetime is capped at the Session TTL.
    const runCall = sendSpy.mock.calls.find(([c]) => c instanceof RunMicrovmCommand);
    expect((runCall![0] as RunMicrovmCommand).input.maximumDurationInSeconds).toBe(3600);
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.join("\n")).not.toContain(SECRET_JWE);
    expect(lines.join("\n")).not.toContain("mvm-1.example.aws");
  });
});

describe("On-demand MicroVM auth token minter", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function fakeClient(tokens: string[]) {
    const inputs: unknown[] = [];
    return {
      inputs,
      client: {
        send: vi.fn(async (command: CreateMicrovmAuthTokenCommand) => {
          inputs.push(command.input);
          return { authToken: { "X-aws-proxy-auth": tokens.shift() ?? "" } };
        }),
      },
    };
  }

  it("mints a short-lived (15 min) port-3000 token and caches it until near expiry", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    let now = 1_000_000;
    const fake = fakeClient(["jwe-1", "jwe-2"]);
    const mint = createAuthTokenMinter({ now: () => now, clientFor: () => fake.client as never });

    expect(AUTH_TOKEN_TTL_MINUTES).toBe(15);
    expect(await mint("us-east-1", "mvm-1")).toBe("jwe-1");
    expect(fake.inputs).toEqual([
      { microvmIdentifier: "mvm-1", expirationInMinutes: 15, allowedPorts: [{ port: 3000 }] },
    ]);
    now += 11 * 60_000; // 4 min left > 3 min skew: cached
    expect(await mint("us-east-1", "mvm-1")).toBe("jwe-1");
    now += 2 * 60_000; // 2 min left: refreshed
    expect(await mint("us-east-1", "mvm-1")).toBe("jwe-2");
    expect(fake.inputs).toHaveLength(2);
  });

  it("deduplicates concurrent mints and never logs the JWE", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => {
      lines.push(a.map(String).join(" "));
    });
    const fake = fakeClient([SECRET_JWE]);
    const mint = createAuthTokenMinter({ clientFor: () => fake.client as never });
    const [a, b] = await Promise.all([mint("us-east-1", "mvm-9"), mint("us-east-1", "mvm-9")]);
    expect(a).toBe(SECRET_JWE);
    expect(b).toBe(SECRET_JWE);
    expect(fake.inputs).toHaveLength(1);
    expect(lines.join("\n")).not.toContain(SECRET_JWE);
  });

  it("fails closed when the API returns no token", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const fake = fakeClient([""]);
    const mint = createAuthTokenMinter({ clientFor: () => fake.client as never });
    await expect(mint("us-east-1", "mvm-2")).rejects.toThrow(/no X-aws-proxy-auth/);
  });
});

describe("terminateMicroVm rethrows failures so the caller keeps the slot", () => {
  afterEach(() => vi.restoreAllMocks());

  it("logs and rethrows when TerminateMicrovm fails", async () => {
    vi.spyOn(LambdaMicrovmsClient.prototype, "send").mockImplementation((async (command: unknown) => {
      if (command instanceof TerminateMicrovmCommand) throw new Error("ThrottlingException");
      throw new Error("unexpected command");
    }) as never);
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const ops = createMicroVmOperations(
      readMicroVmLaunchConfig({ MICROVM_IMAGE_REF: "arn:aws:lambda:us-east-1:111122223333:microvm-image:img" }),
    );

    await expect(
      ops.terminateMicroVm({
        sessionId: "s1",
        microVmId: "mvm-1",
        ephemeralStorageId: "mvm-1",
        launchRegion: "us-east-1",
        reason: "provision-failed",
      }),
    ).rejects.toThrow("ThrottlingException");
    expect(errorLog).toHaveBeenCalled();
  });
});
