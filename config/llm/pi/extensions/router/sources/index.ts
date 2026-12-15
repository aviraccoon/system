/**
 * Every router `/router` knows. One module per router; the command reads this
 * list and nothing else about them.
 */

import { openrouter } from "./openrouter";
import { opper } from "./opper";
import type { RouteSource } from "./types";

export const sources: readonly RouteSource[] = [opper, openrouter];
