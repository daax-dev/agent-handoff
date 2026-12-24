// Loaded by `bun test` through bunfig.toml.
import { afterAll } from "bun:test";
import { setup, teardown } from "./agent-guard.js";

setup();
afterAll(teardown); // runs after each test file
