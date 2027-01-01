import { expect, test } from "bun:test";
import { Failure } from "./util";
import { ResponsesEventStream } from "./inference";

test("response stream accepts text followed by a done sentinel", () => {
  const stream = new ResponsesEventStream();
  expect(stream.accept(": keep-alive")).toBeNull();
  expect(stream.accept("event: response.output_text.delta")).toBeNull();
  expect(stream.accept('data: {"type":"response.output_text.delta","delta":"Hello"}')).toBeNull();
  expect(stream.accept("")).toBe("Hello");
  expect(stream.accept("event: response.completed")).toBeNull();
  expect(
    stream.accept(
      'data: {"type":"response.completed","response":{"usage":{"input_tokens":1,"output_tokens":1}}}',
    ),
  ).toBeNull();
  expect(stream.accept("")).toBeNull();
  expect(stream.accept("data: [DONE]")).toBeNull();
  expect(stream.accept("")).toBeNull();
  expect(stream.text).toBe("Hello");
  expect(stream.input).toBe(1);
  expect(stream.output).toBe(1);
  expect(stream.completed).toBe(true);
});

test("response stream reports malformed JSON events", () => {
  const stream = new ResponsesEventStream();
  expect(() => {
    stream.accept("data: {not-json}");
    stream.accept("");
  }).toThrow(Failure);
});
