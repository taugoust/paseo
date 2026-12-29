import { topologyKinds } from "@taugoust/pi-terminal/topology";

/** Whether an ID names a terminal topology project or workspace of any backend. */
export function isTopologyId(id: string | null | undefined, kind: "prj" | "wks"): id is string {
  return !!id && topologyKinds.some((backend) => id.startsWith(`${kind}_${backend}_`));
}
