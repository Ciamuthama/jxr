import assert from "node:assert/strict";
import test from "node:test";
import { OrderedCaptureBuffer } from "../src/orderedCaptureBuffer.ts";

test("holds later captures until earlier screenshots finish", () => {
  const buffer = new OrderedCaptureBuffer();
  const second = { sequence: 2, screenshot: "second" };
  const first = { sequence: 1, screenshot: "first" };

  assert.deepEqual(buffer.push(second), []);
  assert.deepEqual(buffer.push(first), [first, second]);
});

test("capture errors still advance sequence and release later steps", () => {
  const buffer = new OrderedCaptureBuffer();
  const failed = { sequence: 1, error: "capture failed" };
  const next = { sequence: 2, screenshot: "next" };

  assert.deepEqual(buffer.push(failed), [failed]);
  assert.deepEqual(buffer.push(next), [next]);
});

test("ignores duplicate results after sequence already advanced", () => {
  const buffer = new OrderedCaptureBuffer();
  const first = { sequence: 1, screenshot: "first" };

  assert.deepEqual(buffer.push(first), [first]);
  assert.deepEqual(buffer.push(first), []);
});
