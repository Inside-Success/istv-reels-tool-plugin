"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const config = require("../js/config");

const shipped = config.readConfigFile();
const NEW = "https://reels-tool.insidesuccess.ai";
const OLD = "https://istv-reels-tool-plugin.onrender.com";
const resolve = (userFile, env = {}) => config.resolve({ env, file: shipped, userFile });

test("the shipped address is the new backend", () => {
  assert.equal(resolve({}).backendUrl, NEW);
});

test("a saved address from before the move is ignored, and the token is kept", () => {
  for (const url of [OLD, OLD + "/", " " + OLD.toUpperCase()]) {
    const got = resolve({ backendUrl: url, authToken: "kept" });
    assert.equal(got.backendUrl, NEW);
    assert.equal(got.authToken, "kept");
  }
});

test("any other saved address, and the environment, still win", () => {
  assert.equal(resolve({ backendUrl: "https://mine.example.com/" }).backendUrl, "https://mine.example.com");
  assert.equal(resolve({}, { ISTV_BACKEND_URL: OLD }).backendUrl, OLD);
});
