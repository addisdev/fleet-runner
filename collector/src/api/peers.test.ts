/** Which paths on a peer the read proxy may ask for. */
import { peerPath } from "./peers.js";

type Check = (name: string, cond: boolean, detail?: string) => void;

export function runPeerProxyChecks(check: Check) {
  const is = (name: string, rest: string, want: string | null) => check(name, peerPath(rest) === want, String(peerPath(rest)));
  is("a peer's summary is proxied", "overview", "overview");
  is("a page under an allowed word is proxied", "jobs/j-1/results", "jobs/j-1/results");
  for (const rest of ["", "artifacts/abc", "overviews", "/overview", "artifacts/../jobs", "../dash", "overview\\..\\..\\dash"]) is(`not on the list, refused: ${JSON.stringify(rest)}`, rest, null);
  for (const rest of ["overview/../artifacts/abc", "overview/../../dash", "jobs/../../../elsewhere", "jobs/./x", "jobs/.."]) is(`a path that climbs is refused: ${JSON.stringify(rest)}`, rest, null);
  is("a query mark in an id stays in the id", "jobs/a?b#c", "jobs/a%3Fb%23c");
  is("half a character is refused, not thrown", "jobs/\ud800", null);

  // What is let through still ends under its own word once the URL parser has had its say.
  for (const rest of ["jobs/x\\..\\..\\dash", "overview/%2e%2e/%2e%2e/dash", "overview/.\t./.\t./dash", "jobs/@elsewhere", "jobs//elsewhere/x"]) {
    const url = new URL(`http://brain/lab/api/${peerPath(rest)}`);
    const word = rest.split("/")[0];
    check(`stays under its word on the same peer: ${JSON.stringify(rest)}`, url.host === "brain" && url.pathname.startsWith(`/lab/api/${word}/`) && !url.search, url.href);
  }
}
