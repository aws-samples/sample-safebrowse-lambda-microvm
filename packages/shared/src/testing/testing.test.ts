// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { ControllableClock } from "./clock.js";
import { forAllProperty, propertyTag } from "./property.js";

describe("ControllableClock", () => {
  it("does not advance on its own", () => {
    const clock = new ControllableClock(1000);
    expect(clock.now()).toBe(1000);
  });

  it("fires timers when time is advanced past their due point", () => {
    const clock = new ControllableClock(0);
    const fired: string[] = [];
    clock.setTimer(() => fired.push("a"), 100);
    clock.setTimer(() => fired.push("b"), 250);

    clock.advance(100);
    expect(fired).toEqual(["a"]);
    expect(clock.now()).toBe(100);

    clock.advance(200);
    expect(fired).toEqual(["a", "b"]);
    expect(clock.now()).toBe(300);
  });

  it("fires timers in chronological order regardless of insertion order", () => {
    const clock = new ControllableClock(0);
    const order: number[] = [];
    clock.setTimer(() => order.push(3), 300);
    clock.setTimer(() => order.push(1), 100);
    clock.setTimer(() => order.push(2), 200);

    clock.runAll();
    expect(order).toEqual([1, 2, 3]);
  });

  it("does not fire cancelled timers", () => {
    const clock = new ControllableClock(0);
    let fired = false;
    const handle = clock.setTimer(() => {
      fired = true;
    }, 100);
    handle.cancel();
    clock.advance(500);
    expect(fired).toBe(false);
    expect(clock.pendingTimerCount()).toBe(0);
  });
});

describe("property helper", () => {
  it("builds the canonical property tag", () => {
    expect(propertyTag(1, "One MicroVM per session")).toBe(
      "Feature: safebrowse-microvm, Property 1: One MicroVM per session",
    );
  });

  it("runs a tagged property with at least 100 iterations", () => {
    // Trivial sanity property to confirm the helper wiring works end-to-end.
    forAllProperty(
      0,
      "addition is commutative",
      fc.integer(),
      fc.integer(),
      (a, b) => a + b === b + a,
    );
  });
});
