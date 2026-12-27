import { afterAll } from "bun:test";
import { report } from "./instrument.ts";

afterAll(report);
