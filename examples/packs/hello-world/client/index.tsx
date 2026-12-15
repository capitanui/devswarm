import { lazy } from "react";
import type { ClientPack } from "../../../ui/client/src/moduleApi";

/**
 * The client side of the pack's modules, by module id: the component of each
 * tab the module declares in pack.ts. `lazy` makes the tab its own chunk,
 * downloaded the first time the server says the module is on.
 */
const pack: ClientPack = {
  greeting: { tabs: { greeting: lazy(() => import("./GreetingTab")) } },
};

export default pack;
