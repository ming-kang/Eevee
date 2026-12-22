import { lazy } from "react";
import { whenReachable } from "./connection.ts";

export const lazyPart: typeof lazy = (load) => lazy(() => whenReachable(load));
