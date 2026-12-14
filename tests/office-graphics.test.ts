import { afterEach, expect, test, setSystemTime } from "bun:test";
import { Graphics } from "../herdr-plugin/office/src/graphics.mjs";

afterEach(() => setSystemTime());

test("a transient probe timeout is retried on a later poll", async () => {
  const timeout = Object.assign(new Error("timeout waiting for pane.graphics.info"), { code: "timeout" });
  let calls = 0;
  const api = {
    request: async () => {
      calls += 1;
      if (calls === 1) throw timeout;
      return { cell_width_px: 8, cell_height_px: 16, pane_visible: true };
    },
  };
  const graphics = new Graphics(api, "pane-1");
  setSystemTime(new Date(10_000));
  graphics.poll();
  await new Promise((done) => setTimeout(done, 0));
  expect(calls).toBe(1);
  expect(graphics.caps).toBeNull();
  setSystemTime(new Date(12_000));
  graphics.poll();
  await new Promise((done) => setTimeout(done, 0));
  expect(calls).toBe(2);
  expect(graphics.caps?.cellW).toBe(8);
});

test("a probe that keeps failing is given up on instead of asked forever", async () => {
  const failure = Object.assign(new Error("server error"), { code: "server_error" });
  let calls = 0;
  const api = {
    request: async () => {
      calls += 1;
      throw failure;
    },
  };
  const graphics = new Graphics(api, "pane-1");
  for (let i = 0; i < 10; i += 1) {
    setSystemTime(new Date(10_000 + i * 2_000));
    graphics.poll();
    await new Promise((done) => setTimeout(done, 0));
  }
  expect(calls).toBe(3);
  expect(graphics.off).toBe(true);
});
