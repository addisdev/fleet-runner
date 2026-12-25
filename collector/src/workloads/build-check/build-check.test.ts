/** build-check's decisions, with no phone: which row is the tab bar, what an install answer means, and the line a person reads. */
import type { A11yNode } from "../../a11y-tree.js";
import { bottomTabs, emptyScreen, failureLine, installAnswer, namedTabs, parseVersion, storePage, type Problem } from "./index.js";

type Check = (name: string, cond: boolean, detail?: string) => void;

const APP = "com.example.app";
const SIZE = { width: 1080, height: 2220 };
const node = (o: Partial<A11yNode>): A11yNode => ({
  cls: "android.view.View", text: "", label: "", id: "", value: "", tappable: false, enabled: true, bounds: null, depth: 3, pkg: APP, ...o,
});
const tab = (label: string, i: number, n = 4): A11yNode[] => {
  const w = SIZE.width / n;
  const bounds = { x: i * w, y: 1920, w, h: 150 };
  // Compose: the tappable node has no words, the Text inside it does.
  return [node({ tappable: true, bounds }), node({ text: label, bounds: { x: i * w + 60, y: 2010, w: 120, h: 40 }, depth: 5 })];
};

export function runBuildCheckChecks(check: Check) {
  const bar = ["Today", "Journal", "Spaces", "You"].flatMap((l, i) => tab(l, i));
  const content = node({ tappable: true, text: "Open the day", bounds: { x: 40, y: 1700, w: 1000, h: 120 } });
  const sys = [0, 1, 2].map((i) => node({ tappable: true, label: ["Back", "Home", "Recents"][i], pkg: "com.android.systemui", bounds: { x: i * 360, y: 2094, w: 360, h: 126 } }));
  const got = bottomTabs([content, ...bar, ...sys], SIZE, APP);
  check("build-check: the bar's tabs, in order, named by the words inside them", got.map((t) => t.label).join() === "Today,Journal,Spaces,You", JSON.stringify(got));
  check("build-check: the phone's own back, home and recents are not tabs", bottomTabs(sys, SIZE, APP).length === 0);
  check("build-check: Skip and Next along the bottom are not tabs", bottomTabs([...tab("Skip", 0), ...tab("Next", 3)], SIZE, APP).length === 0);
  check("build-check: a keyboard's row is not tabs", bottomTabs(Array.from({ length: 10 }, (_, i) => tab("qwertyuiop"[i], i, 10)).flat(), SIZE, APP).length === 0);
  const fab = [node({ tappable: true, label: "Add", bounds: { x: 500, y: 1935, w: 80, h: 80 }, depth: 6 })];
  check("build-check: a button inside a tab is the same tab", bottomTabs([...tab("A", 0, 3), ...tab("B", 1, 3), ...fab, ...tab("C", 2, 3)], SIZE, APP).length === 3);
  const open = tab("Home", 0, 3).map((n) => ({ ...n, tappable: false }));
  const three = bottomTabs([...open, ...tab("Plants", 1, 3), ...tab("Care", 2, 3)], SIZE, APP);
  check("build-check: the open tab counts though it cannot be tapped", three.map((t) => t.label).join() === "Home,Plants,Care", JSON.stringify(three));
  const dots = node({ label: "Page 1 of 3", bounds: { x: 450, y: 1980, w: 180, h: 30 } });
  check("build-check: page dots between Skip and Next are not a tab", bottomTabs([...tab("Skip", 0, 3), dots, ...tab("Next", 2, 3)], SIZE, APP).length === 0);
  check("build-check: no tree is no tabs", bottomTabs(null, SIZE, APP).length === 0);

  const named = namedTabs([node({ tappable: true, text: "Journal", bounds: { x: 0, y: 100, w: 200, h: 60 } }), ...bar], ["journal", "Money"]);
  check("build-check: a named tab is the lowest control with that word, not a heading", named[0].at?.y === 1995, JSON.stringify(named));
  check("build-check: a named tab that is not there has nowhere to tap", named[1].at === null);

  check("build-check: installed", installAnswer(null).kind === "ok");
  check("build-check: too old an Android is a skip, not a failure", installAnswer("Failure [INSTALL_FAILED_OLDER_SDK: Requires newer sdk]").kind === "skip");
  check("build-check: a full phone is a skip", installAnswer("Failure [INSTALL_FAILED_INSUFFICIENT_STORAGE]").kind === "skip");
  check("build-check: another key is its own answer", installAnswer("Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE: signatures do not match]").kind === "signer");
  check("build-check: a broken package is a failure", installAnswer("Failure [INSTALL_PARSE_FAILED_NOT_APK]").kind === "fail");
  check("build-check: a phone unplugged mid-copy is a skip", installAnswer("adb: device '123' not found").kind === "skip");

  const none = Buffer.alloc(0);
  check("build-check: an app that refuses screenshots is read from its tree", emptyScreen({ png: none, nodes: bar }, APP) === false);
  check("build-check: and a tree with no words of its own is an empty screen", emptyScreen({ png: none, nodes: [node({}), ...sys] }, APP) === true);
  check("build-check: neither picture nor tree is no evidence", emptyScreen({ png: none, nodes: null }, APP) === null);

  const word = (text: string, y: number): A11yNode => node({ text, pkg: "com.android.vending", bounds: { x: 200, y, w: 160, h: 60 } });
  const ad = [word("Sponsored", 1430), word("Some Game", 1500), word("Install", 1560)];
  const page = (...n: A11yNode[]) => storePage([word("HomeLake (Internal Early Access)", 700), ...n, ...ad], "HomeLake");
  const up = page(word("Uninstall", 1040), word("Update", 1040));
  check("build-check: Play offers an update", up.kind === "press" && up.button === "Update" && up.y === 1070, JSON.stringify(up));
  check("build-check: Play offers a first install", page(word("Install", 1040)).kind === "press");
  check("build-check: another app's Install button is never pressed", page(word("Uninstall", 1040), word("Open", 1040)).kind === "current");
  check("build-check: nor when the app's own button has not drawn yet", page().kind === "unread");
  check("build-check: nor on another app's page", storePage([word("Some Game", 700), word("Install", 1040)], "HomeLake").kind === "unread");
  const sheet = storePage([word("Install", 300), word("GreenFolio: Plant Collectors (Internal Beta)", 1140), word("Install", 1675), word("Sponsored", 2100)], "GreenFolio");
  check("build-check: a half-height page is read, and the button above it is not", sheet.kind === "press" && sheet.y === 1705, JSON.stringify(sheet));
  check("build-check: an app Play does not offer this account", storePage([word("Item not found.", 940), word("Try again", 1080)], "HomeLake").kind === "absent");

  const v = parseVersion("    versionCode=1124 minSdk=28 targetSdk=36\n    versionName=0.8.81\n");
  check("build-check: the version on the phone", v?.code === 1124 && v.name === "0.8.81");
  check("build-check: not installed has no version", parseVersion("Unable to find package") === null);

  const p = (screen: string, detail: string): Problem => ({ stage: "tabs", screen, kind: "crash", detail });
  check("build-check: nothing wrong is no error", failureLine([]) === undefined);
  check("build-check: the line names the screen", failureLine([p("Journal", "it crashed (NullPointerException)")]) === "failed at Journal: it crashed (NullPointerException)");
  check("build-check: and counts the rest", failureLine([p("Journal", "it crashed"), p("You", "blank")])!.endsWith("(and 1 more)"));
}
