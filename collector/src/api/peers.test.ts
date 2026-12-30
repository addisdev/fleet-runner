/** Which addresses on a peer the read proxy may ask for, judged after the URL parser has had its say. */
import { peerTarget } from "./peers.js";

type Check = (name: string, cond: boolean, detail?: string) => void;

export function runPeerProxyChecks(check: Check) {
  const at = (rest: string, query = "", base = "http://brain:8788") => peerTarget(base, rest, query)?.href ?? null;
  check("a peer's summary is proxied with its query", at("overview", "?a=1") === "http://brain:8788/api/overview?a=1", String(at("overview", "?a=1")));
  check("a page under an allowed word is proxied", at("jobs/j-1/results") === "http://brain:8788/api/jobs/j-1/results");
  check("a peer below a path keeps it", at("jobs", "", "http://brain/lab") === "http://brain/lab/api/jobs");
  check("a word that is not on the list is refused", at("artifacts/abc") === null && at("overviews") === null && at("") === null);
  for (const rest of [
    "overview/../artifacts/abc", "overview/../../dash", "overview/%2e%2e/%2e%2e/dash", "overview/.%2E/../dash", "overview\\..\\..\\dash",
    "overview/.\t./../dash", "../dash", "jobs/../../../elsewhere",
  ]) check(`a path that climbs out is refused: ${JSON.stringify(rest)}`, at(rest) === null && at(rest, "", "http://brain/lab") === null, String(at(rest)));
  check("a path that climbs and comes back to the list is judged by where it ends", at("artifacts/../jobs") === "http://brain:8788/api/jobs");
}
