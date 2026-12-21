import { expect, test } from "bun:test";
import { gotoLoopback, LOOPBACK_NAVIGATION_ATTEMPTS } from "./helpers/loopback-navigation";

const REFUSED = "page.goto: net::ERR_NO_BUFFER_SPACE at http://127.0.0.1:1/";

function scriptedPage(failures: readonly string[]) {
  const calls: string[] = [];
  const page = {
    goto: async (url: string) => {
      calls.push(url);
      const failure = failures[calls.length - 1];
      if (failure !== undefined) throw new Error(failure);
      return null;
    },
  };
  return { page, calls };
}

test("Given buffer-space refusals below the limit When the loopback page is opened Then the next attempt opens it", async () => {
  const { page, calls } = scriptedPage(Array.from({ length: LOOPBACK_NAVIGATION_ATTEMPTS - 1 }, () => REFUSED));
  await gotoLoopback(page, "http://127.0.0.1:1/");
  expect(calls).toHaveLength(LOOPBACK_NAVIGATION_ATTEMPTS);
});

test("Given a buffer-space refusal on every attempt When the loopback page is opened Then the refusal is thrown after the limit", async () => {
  const { page, calls } = scriptedPage(Array.from({ length: LOOPBACK_NAVIGATION_ATTEMPTS + 1 }, () => REFUSED));
  await expect(gotoLoopback(page, "http://127.0.0.1:1/")).rejects.toThrow("net::ERR_NO_BUFFER_SPACE");
  expect(calls).toHaveLength(LOOPBACK_NAVIGATION_ATTEMPTS);
});

test("Given any other navigation failure When the loopback page is opened Then it is thrown without another attempt", async () => {
  const { page, calls } = scriptedPage(["page.goto: net::ERR_CONNECTION_REFUSED at http://127.0.0.1:1/"]);
  await expect(gotoLoopback(page, "http://127.0.0.1:1/")).rejects.toThrow("net::ERR_CONNECTION_REFUSED");
  expect(calls).toHaveLength(1);
});
