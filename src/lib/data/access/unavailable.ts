import "server-only";

import { DataUnavailable } from "../internal/policy";

/**
 * What a page's read gives when the records can't be reached. It is never null, so a page that
 * calls notFound() for a missing record can't send an outage there.
 */
export const unavailable: unique symbol = Symbol("unavailable");

/**
 * The read's result, or `outage` (`unavailable` by default) when the records can't be reached.
 * Anything else is thrown on as it came. That keeps a bug outside a read's query from showing as an
 * outage; readAccessData reports any failure inside the query itself as DataUnavailable, and logs
 * the error's name when it does.
 */
export function orUnavailable<T>(read: Promise<T>): Promise<T | typeof unavailable>;
export function orUnavailable<T, U>(read: Promise<T>, outage: U): Promise<T | U>;
export async function orUnavailable(read: Promise<unknown>, outage: unknown = unavailable) {
  try {
    return await read;
  } catch (error) {
    if (error instanceof DataUnavailable) return outage;
    throw error;
  }
}

// Copyright (c) 2026 Sanad Hamad. All rights reserved. See LICENSE.
