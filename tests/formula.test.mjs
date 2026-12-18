import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";

import handler, { normalizeLatex, renderLatexSvg } from "../api/formula.mjs";

test("normalizeLatex validates input", () => {
  assert.equal(normalizeLatex("  x^2 + 1  "), "x^2 + 1");
  assert.throws(() => normalizeLatex("   "), /公式内容不能为空/);
  assert.throws(() => normalizeLatex(123), /请提供需要渲染的 LaTeX 文本/);
  assert.throws(() => normalizeLatex("x".repeat(4001)), /公式过长/);
});

test("renderLatexSvg renders a formula with finite dimensions", () => {
  const result = renderLatexSvg("x^2 + y^2 = z^2");
  assert.match(result.svg, /^<svg /);
  assert.match(result.svg, /viewBox="/);
  assert.ok(result.width > 0 && Number.isFinite(result.width));
  assert.ok(result.height > 0 && Number.isFinite(result.height));
});

test("renderLatexSvg rejects invalid LaTeX", () => {
  assert.throws(() => renderLatexSvg("\\frac{1}{"), /LaTeX|渲染/);
});

test("renderLatexSvg does not emit links or event handlers", () => {
  const result = renderLatexSvg("\\href{javascript:alert(1)}{x}");
  assert.doesNotMatch(result.svg, /href|javascript:|on[a-z]+\s*=/i);
});

function mockResponse() {
  return {
    statusCode: 0,
    headers: {},
    body: "",
    setHeader(name, value) {
      this.headers[name.toLowerCase()] = value;
    },
    end(chunk) {
      this.body += chunk || "";
    },
  };
}

async function callHandler(method, body, headers = {}) {
  const request = Readable.from(body === undefined ? [] : [body]);
  request.method = method;
  request.body = body;
  request.headers = headers;
  const response = mockResponse();
  await handler(request, response);
  return {
    status: response.statusCode,
    payload: JSON.parse(response.body),
    headers: response.headers,
  };
}

test("formula handler renders valid requests and rejects invalid ones", async () => {
  const ok = await callHandler("POST", JSON.stringify({ latex: "\\int_0^1 x dx" }));
  assert.equal(ok.status, 200);
  assert.ok(ok.payload.svg.startsWith("<svg "));
  assert.ok(ok.payload.width > 0);
  assert.match(ok.headers["x-request-id"], /^[A-Za-z0-9._-]+$/);

  const invalid = await callHandler("POST", JSON.stringify({ latex: "" }));
  assert.equal(invalid.status, 400);
  assert.match(invalid.payload.error, /公式内容不能为空/);

  const badJson = await callHandler("POST", "{");
  assert.equal(badJson.status, 400);

  const wrongMethod = await callHandler("GET");
  assert.equal(wrongMethod.status, 405);
});

test("formula handler rejects oversized requests", async () => {
  const oversizedBody = JSON.stringify({ latex: "x", padding: "a".repeat(70 * 1024) });
  const result = await callHandler("POST", oversizedBody);
  assert.equal(result.status, 413);
  assert.match(result.payload.error, /64 KB/);

  const oversizedLatex = await callHandler(
    "POST",
    JSON.stringify({ latex: "x".repeat(4001) }),
  );
  assert.equal(oversizedLatex.status, 400);
  assert.match(oversizedLatex.payload.error, /公式过长/);
});

test("formula handler rate limits bursts by client IP", async () => {
  const headers = { "x-forwarded-for": "198.51.100.77" };
  for (let index = 0; index < 12; index += 1) {
    const ok = await callHandler("POST", JSON.stringify({ latex: "x" }), headers);
    assert.equal(ok.status, 200);
  }
  const limited = await callHandler("POST", JSON.stringify({ latex: "x" }), headers);
  assert.equal(limited.status, 429);
  assert.match(limited.payload.error, /请求过于频繁/);
});
