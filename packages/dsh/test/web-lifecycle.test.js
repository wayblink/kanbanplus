import assert from "node:assert/strict";
import test from "node:test";

import { createWebController } from "../src/web.js";

/** A launch gate so the test can act while `launchWebServer` is in flight. */
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** The members of a launched server the controller depends on. */
function fakeServer(url) {
  return {
    url,
    exited: false,
    stops: 0,
    async stop() {
      this.stops += 1;
      this.exited = true;
    },
  };
}

const START_CANCELLED = "UKB_WEB_START_CANCELLED";
const DISPOSED = "UKB_WEB_DISPOSED";

test("stopping while a launch is in flight stops the server that arrives", async () => {
  const gate = deferred();
  const first = fakeServer("http://127.0.0.1:7000/?token=first");
  const second = fakeServer("http://127.0.0.1:7001/?token=second");
  let launches = 0;
  const controller = createWebController({
    launch: async () => {
      launches += 1;
      return launches === 1 ? gate.promise : second;
    },
  });

  const starting = controller.start();
  const stopping = controller.stop();
  gate.resolve(first);

  await assert.rejects(starting, (error) => error.code === START_CANCELLED);
  const result = await stopping;
  assert.equal(result.stopped, true);
  assert.equal(result.url, first.url);
  assert.equal(first.stops, 1, "the late process is stopped exactly once");
  assert.equal(first.exited, true);

  // A stop must not poison the next launch.
  const again = await controller.start();
  assert.equal(again.url, second.url);
  assert.equal(again.reused, false);
  assert.equal(launches, 2);
  await controller.dispose();
  assert.equal(second.stops, 1);
});

test("disposing while a launch is in flight stops the process and keeps no reference", async () => {
  const gate = deferred();
  const server = fakeServer("http://127.0.0.1:7002/?token=late");
  let launches = 0;
  const controller = createWebController({
    launch: async () => {
      launches += 1;
      return gate.promise;
    },
  });

  const starting = controller.start();
  const disposing = controller.dispose();
  gate.resolve(server);

  await assert.rejects(starting, (error) => error.code === START_CANCELLED);
  await disposing;
  assert.equal(server.stops, 1, "the orphan process is stopped on dispose");
  assert.equal(server.exited, true);
  await assert.rejects(controller.start(), (error) => error.code === DISPOSED);
  assert.equal(launches, 1, "a disposed controller never launches again");
});

test("repeated start reuses the running server and stop ends it", async () => {
  const server = fakeServer("http://127.0.0.1:7003/?token=reuse");
  let launches = 0;
  const controller = createWebController({
    launch: async () => {
      launches += 1;
      return server;
    },
  });

  const first = await controller.start();
  const second = await controller.start();
  assert.equal(first.reused, false);
  assert.equal(second.reused, true);
  assert.equal(launches, 1);

  const stopped = await controller.stop();
  assert.deepEqual(stopped, {
    stopped: true,
    url: server.url,
    cancelled: false,
  });
  assert.equal(server.stops, 1);

  const none = await controller.stop();
  assert.equal(none.stopped, false);
});

test("dispose stops a running server", async () => {
  const server = fakeServer("http://127.0.0.1:7004/?token=running");
  const controller = createWebController({ launch: async () => server });

  await controller.start();
  await controller.dispose();
  assert.equal(server.stops, 1);
  assert.equal(server.exited, true);
});
