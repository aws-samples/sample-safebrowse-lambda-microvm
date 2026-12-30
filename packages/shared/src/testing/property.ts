// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * Property-based test helpers for SafeBrowse.
 *
 * Every correctness property in the design is tagged with a stable, greppable
 * label of the form:
 *
 *   `Feature: safebrowse-microvm, Property {n}: {text}`
 *
 * and must run at least {@link MIN_PROPERTY_RUNS} (100) iterations. These helpers
 * centralize that convention so individual property tests only declare the
 * property number, its human-readable text, the generator(s), and the predicate.
 */
import fc from "fast-check";

/** The feature label shared by every SafeBrowse property test tag. */
export const FEATURE_NAME = "safebrowse-microvm";

/** Minimum fast-check iterations required for any tagged property. */
export const MIN_PROPERTY_RUNS = 100;

/**
 * Build the canonical tag string for a property.
 *
 * @example
 *   propertyTag(1, "One MicroVM per session")
 *   // => "Feature: safebrowse-microvm, Property 1: One MicroVM per session"
 */
export function propertyTag(propertyNumber: number, text: string): string {
  return `Feature: ${FEATURE_NAME}, Property ${propertyNumber}: ${text}`;
}

/** Options accepted by {@link forAllProperty}, mirroring a subset of fast-check params. */
export interface PropertyRunOptions {
  /** Iterations to run. Defaults to and is floored at {@link MIN_PROPERTY_RUNS}. */
  numRuns?: number;
  /** Optional fixed seed for reproducibility. */
  seed?: number;
  /** Optional explicit examples always checked in addition to generated ones. */
  examples?: unknown[][];
}

/**
 * Assert that `predicate` holds for all generated inputs, enforcing the SafeBrowse
 * property conventions (>= 100 runs). The returned {@link propertyTag} is included
 * in any failure message so counterexamples are traceable to the design property.
 *
 * Overloads support 1..3 arbitraries; add more as properties require them.
 */
export function forAllProperty<T0>(
  propertyNumber: number,
  text: string,
  arb0: fc.Arbitrary<T0>,
  predicate: (a0: T0) => boolean | void,
  options?: PropertyRunOptions,
): void;
export function forAllProperty<T0, T1>(
  propertyNumber: number,
  text: string,
  arb0: fc.Arbitrary<T0>,
  arb1: fc.Arbitrary<T1>,
  predicate: (a0: T0, a1: T1) => boolean | void,
  options?: PropertyRunOptions,
): void;
export function forAllProperty<T0, T1, T2>(
  propertyNumber: number,
  text: string,
  arb0: fc.Arbitrary<T0>,
  arb1: fc.Arbitrary<T1>,
  arb2: fc.Arbitrary<T2>,
  predicate: (a0: T0, a1: T1, a2: T2) => boolean | void,
  options?: PropertyRunOptions,
): void;
export function forAllProperty(
  propertyNumber: number,
  text: string,
  ...rest: unknown[]
): void {
  const tag = propertyTag(propertyNumber, text);

  // The trailing args are: one or more arbitraries, then the predicate, then
  // optionally an options object.
  let options: PropertyRunOptions = {};
  const args = [...rest];
  const last = args[args.length - 1];
  if (last !== undefined && typeof last !== "function" && !isArbitrary(last)) {
    options = args.pop() as PropertyRunOptions;
  }
  const predicate = args.pop() as (...values: unknown[]) => boolean | void;
  const arbitraries = args as fc.Arbitrary<unknown>[];

  const wrapped = (...values: unknown[]): boolean => {
    const result = predicate(...values);
    // `void`-returning predicates rely on thrown assertions; treat as pass.
    return result === undefined ? true : result;
  };

  const property = fc.property(
    ...(arbitraries as [fc.Arbitrary<unknown>]),
    wrapped as (a: unknown) => boolean,
  );

  const numRuns = Math.max(MIN_PROPERTY_RUNS, options.numRuns ?? MIN_PROPERTY_RUNS);
  const params: fc.Parameters<unknown[]> = {
    numRuns,
    ...(options.seed !== undefined ? { seed: options.seed } : {}),
    ...(options.examples !== undefined
      ? { examples: options.examples as unknown[][] & never }
      : {}),
  };

  try {
    fc.assert(property, params);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`[${tag}] property failed:\n${message}`);
  }
}

function isArbitrary(value: unknown): value is fc.Arbitrary<unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { generate?: unknown }).generate === "function"
  );
}
