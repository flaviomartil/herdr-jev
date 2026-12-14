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

test("a layer drawn before a transient probe failure is sent again after recovery", async () => {
  const timeout = Object.assign(new Error("timeout waiting for pane.graphics.info"), { code: "timeout" });
  let failing = false;
  const sets: string[] = [];
  const api = {
    request: async (method: string, params: { layer_id?: string }) => {
      if (method === "pane.graphics.info") {
        if (failing) throw timeout;
        return { cell_width_px: 8, cell_height_px: 16, pane_visible: true };
      }
      if (method === "pane.graphics.set") sets.push(params.layer_id ?? "");
      return {};
    },
  };
  const graphics = new Graphics(api, "pane-1");
  await graphics.probe();
  const canvas = { w: 8, h: 16, png: () => Buffer.from("chart") };
  const frame = { id: "office.board", canvas, signature: "chart-1", region: { x: 0, y: 0, w: 4, h: 2 } };
  graphics.sync([frame]);
  await new Promise((done) => setTimeout(done, 0));
  expect(sets).toHaveLength(1);

  failing = true;
  await graphics.probe();
  expect(graphics.caps).toBeNull();
  expect(graphics.off).toBe(false);

  failing = false;
  await graphics.probe();
  graphics.sync([frame]);
  await new Promise((done) => setTimeout(done, 0));
  expect(sets).toHaveLength(2);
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
