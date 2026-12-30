/** build-check's decisions, with no phone: which row is the tab bar, what an install answer means, and the line a person reads. */
import type { A11yNode } from "../../a11y-tree.js";
import {
  compareBuilds, compareVersions, declineButton, installedFromDevicectl, isNamed, simInstallAnswer, tabBarTabs, testFlightScreen,
} from "./apple.js";
import { playCameOver, bottomTabs, crashLine, emptyScreen, failureLine, installAnswer, namedTabs, parseVersion, sameWords, storePage, wantedBuild, type Problem } from "./index.js";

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
  const page = (...n: A11yNode[]) => storePage([word("Lantern (Internal Early Access)", 700), ...n, ...ad], "Lantern");
  const up = page(word("Uninstall", 1040), word("Update", 1040));
  check("build-check: Play offers an update", up.kind === "press" && up.button === "Update" && up.y === 1070, JSON.stringify(up));
  check("build-check: Play offers a first install", page(word("Install", 1040)).kind === "press");
  check("build-check: another app's Install button is never pressed", page(word("Uninstall", 1040), word("Open", 1040)).kind === "current");
  check("build-check: nor when the app's own button has not drawn yet", page().kind === "unread");
  check("build-check: nor on another app's page", storePage([word("Some Game", 700), word("Install", 1040)], "Lantern").kind === "unread");
  const sheet = storePage([word("Install", 300), word("Fern: Plant Collectors (Internal Beta)", 1140), word("Install", 1675), word("Sponsored", 2100)], "Fern");
  check("build-check: a half-height page is read, and the button above it is not", sheet.kind === "press" && sheet.y === 1705, JSON.stringify(sheet));
  check("build-check: an app Play does not offer this account", storePage([word("Item not found.", 940), word("Try again", 1080)], "Lantern").kind === "absent");

  const v = parseVersion("    versionCode=1124 minSdk=28 targetSdk=36\n    versionName=0.8.81\n");
  check("build-check: the version on the phone", v?.code === 1124 && v.name === "0.8.81");
  check("build-check: not installed has no version", parseVersion("Unable to find package") === null);

  const p = (screen: string, detail: string): Problem => ({ stage: "tabs", screen, kind: "crash", detail });
  const PLAY = "com.android.vending";
  check("build-check: Play over the app right after its update gets one more look", playCameOver(PLAY, true, false));
  check("build-check: a second time it is the app that left", !playCameOver(PLAY, true, true));
  check("build-check: Play over a build adb installed is not Play's update", !playCameOver(PLAY, false, false));
  check("build-check: another app in front is a failure at once", !playCameOver("com.example.other", true, false) && !playCameOver(APP, true, false) && !playCameOver(null, true, false));

  check("build-check: nothing wrong is no error", failureLine([]) === undefined);
  check("build-check: the line names the screen", failureLine([p("Journal", "it crashed (NullPointerException)")]) === "failed at Journal: it crashed (NullPointerException)");
  check("build-check: and counts the rest", failureLine([p("Journal", "it crashed"), p("You", "blank")])!.endsWith("(and 1 more)"));
  check("build-check: a crash with nothing more to say", crashLine("crashed") === "it crashed" && crashLine("SIGSEGV") === "it crashed (SIGSEGV)");

  runAppleChecks(check);
}

/** A node as FleetDriver gives it: the words are in `label`, and most of the tree is unnamed boxes. */
const el = (cls: string, label: string, depth: number, b: [number, number, number, number]): A11yNode => ({
  cls, text: "", label, id: "", value: "", tappable: /Button|Cell/.test(cls), enabled: true, depth, bounds: { x: b[0], y: b[1], w: b[2], h: b[3] },
});

/**
 * TestFlight's list, drawn from what the app looks like and nested the way
 * SwiftUI lists nest. Nobody has signed in on a lab phone yet, so no tree here
 * came from the real one.
 */
const row = (name: string, version: string, button: string | null, y: number): A11yNode[] => [
  el("Cell", "", 8, [0, y, 1206, 260]),
  el("Other", "", 9, [0, y, 1206, 260]),
  el("Image", "", 10, [48, y + 40, 180, 180]),
  el("StaticText", name, 10, [260, y + 40, 600, 60]),
  el("StaticText", `Version ${version}`, 10, [260, y + 110, 600, 45]),
  el("StaticText", "Expires in 89 days", 10, [260, y + 165, 600, 45]),
  ...(button ? [el("Button", button, 10, [930, y + 90, 230, 90])] : []),
];
const list = (...rows: A11yNode[][]): A11yNode[] => [
  el("Application", "TestFlight", 0, [0, 0, 1206, 2622]),
  el("NavigationBar", "Apps", 3, [0, 186, 1206, 318]),
  el("StaticText", "Apps", 4, [48, 359, 286, 122]),
  el("CollectionView", "", 5, [0, 0, 1206, 2622]),
  ...rows.flat(),
];

function runAppleChecks(check: Check) {
  const home = (y = 2373): A11yNode[] => [
    el("StaticText", "Today", 14, [48, 359, 286, 122]),
    el("Button", "Add", 14, [1000, 200, 120, 120]),
    el("TabBar", "Tab Bar", 10, [0, y, 1206, 249]),
    el("Other", "", 11, [192, y, 822, 186]),
    ...["Today", "Journal", "You"].flatMap((l, i) => [
      el("Button", l, 13, [204 + i * 258, y + 12, 282, 162]),
      el("Image", "a picture", 14, [302 + i * 258, y + 27, 87, 88]),
    ]),
  ];
  const tabs = tabBarTabs(home());
  check("build-check: an iPhone's tabs are its tab bar's buttons", tabs.map((t) => t.label).join() === "Today,Journal,You", JSON.stringify(tabs));
  check("build-check: and nothing outside the bar is one", !tabs.some((t) => t.label === "Add"));
  check("build-check: an iPhone screen with no tab bar has no tabs", tabBarTabs([el("Button", "Next", 3, [48, 2300, 1100, 140])]).length === 0);
  check("build-check: a named tab is found in an iPhone's tab bar", namedTabs(home(), ["journal"])[0].at?.y === 2466);

  check("build-check: build 10 is after build 9", compareBuilds("10", "9") === 1);
  check("build-check: 1.10 is after 1.9", compareBuilds("1.10", "1.9") === 1);
  check("build-check: 1.2 and 1.2.0 are the same", compareBuilds("1.2", "1.2.0") === 0);
  check("build-check: a new version starts its builds again", compareVersions({ name: "1.5.0", code: "1" }, { name: "1.4.0", code: "52" }) === 1);

  check("build-check: an app's name, and the name with a subtitle", isNamed("Lantern", "Lantern") && isNamed("Lantern: Your Day", "lantern") && isNamed("Meadow - Map your walks", "Meadow"));
  check("build-check: another app whose name starts the same is another app", !isNamed("Meadow Dev", "Meadow") && !isNamed("Lanterns", "Lantern"));

  const three = list(row("Meadow Dev", "1.4.0 (9)", "Update", 520), row("Meadow", "1.4.0 (52)", "Update", 780), row("Fern", "1.1.5 (126)", "Install", 1040));
  const meadow = testFlightScreen(three, "Meadow");
  check("build-check: TestFlight's Update is pressed in the app's own row", meadow.kind === "press" && meadow.button === "Update" && meadow.y === 915, JSON.stringify(meadow));
  check("build-check: and the row says which build that is", meadow.kind === "press" && meadow.offered?.name === "1.4.0" && meadow.offered.code === "52");
  const gf = testFlightScreen(three, "Fern");
  check("build-check: a first install", gf.kind === "press" && gf.button === "Install");
  const open = testFlightScreen(list(row("Meadow", "1.4.0 (52)", "Open", 520), row("Fern", "1.1.5 (126)", "Update", 780)), "Meadow");
  check("build-check: the next row's Update is never pressed", open.kind === "current" && open.offered?.code === "52", JSON.stringify(open));
  check("build-check: a row still downloading has nothing to press", testFlightScreen(list(row("Meadow", "1.4.0 (52)", null, 520)), "Meadow").kind === "current");
  check("build-check: an app TestFlight does not list", testFlightScreen(three, "Pebble").kind === "absent");
  check("build-check: two rows that both match are not guessed between", testFlightScreen(list(row("Meadow", "1.4.0 (52)", "Update", 520), row("Meadow", "1.3.0 (40)", "Install", 780)), "Meadow").kind === "unread");
  // The button drawn beside its row instead of inside it.
  const beside = list(row("Meadow", "1.4.0 (52)", null, 520), [el("Button", "UPDATE", 6, [930, 610, 230, 90])]);
  check("build-check: a button drawn over the row is the row's", testFlightScreen(beside, "Meadow").kind === "press");

  const why = (nodes: A11yNode[]) => { const s = testFlightScreen(nodes, "Meadow"); return s.kind === "stop" ? s.why : s.kind; };
  const bare = (...n: A11yNode[]) => [el("Application", "TestFlight", 0, [0, 0, 1206, 2622]), ...n];
  check("build-check: signed out", /signed out/.test(why(bare(el("StaticText", "TestFlight", 3, [300, 400, 600, 80]), el("Button", "Sign In", 3, [48, 2300, 1100, 140])))));
  check("build-check: terms are a person's to accept", /accept its terms/.test(why(bare(el("StaticText", "Terms and Conditions", 3, [48, 300, 900, 80]), el("Button", "Accept", 3, [48, 2300, 1100, 140])))));
  check("build-check: a password is a person's to type", /password/.test(why([...three, el("SecureTextField", "Password", 4, [48, 1200, 1100, 120])])));
  check("build-check: an invitation is a person's to accept", /invitation/.test(why(list(row("Meadow", "1.4.0 (52)", "Accept", 520)))));
  check("build-check: a first start is a person's to finish", /not been set up/.test(why(bare(el("StaticText", "Welcome to TestFlight", 3, [48, 300, 900, 80]), el("Button", "Continue", 3, [48, 2300, 1100, 140])))));
  check("build-check: a build that has expired", /no build of Meadow/.test(why(list([...row("Meadow", "1.4.0 (52)", null, 520), el("StaticText", "This beta has expired", 10, [260, 700, 600, 45])]))));
  check("build-check: a screen that is none of these is not read", why(bare(el("StaticText", "Something new", 3, [48, 300, 900, 80]))) === "unread" && testFlightScreen(null, "Meadow").kind === "unread");
  const page = bare(el("StaticText", "Meadow", 4, [320, 260, 500, 80]), el("StaticText", "Version 1.4.0 (52)", 4, [320, 350, 500, 50]), el("Button", "Update", 4, [320, 430, 230, 90]), el("StaticText", "What to Test", 4, [48, 700, 500, 60]));
  check("build-check: the app's own TestFlight page", testFlightScreen(page, "Meadow").kind === "press");
  check("build-check: and another app's page is not read", testFlightScreen(page, "Fern").kind === "unread");

  const q = (title: string, ...labels: string[]) => ({ title, buttons: labels.map((label, i) => ({ label, x: 100 + i, y: 900 })) });
  check("build-check: the app's own permission question is told no", declineButton(q("“Meadow” Would Like to Send You Notifications", "Don’t Allow", "Allow"), "Meadow")?.label === "Don’t Allow");
  check("build-check: the phone's own questions are left alone", declineButton(q("Software Update", "Install Now", "Later"), "Meadow") === null);
  check("build-check: and so is another app's", declineButton(q("“Fern” Would Like to Send You Notifications", "Don’t Allow", "Allow"), "Meadow") === null);

  const apps = { result: { apps: [{ bundleIdentifier: APP, name: "Meadow", version: "1.4.0", bundleVersion: "52" }] } };
  const on = installedFromDevicectl(apps, APP);
  check("build-check: the build on an iPhone", on?.name === "1.4.0" && on.code === "52" && on.title === "Meadow");
  check("build-check: an app that is not on it", installedFromDevicectl({ result: { apps: [] } }, APP) === null && installedFromDevicectl(null, APP) === null);

  // As `simctl install` printed them on an iOS 27.2 simulator.
  check("build-check: too old an iOS is a skip", simInstallAnswer("(domain=IXUserPresentableErrorDomain, code=16):\nApp installation failed: “Demo” Requires a Newer Version of iOS").kind === "skip");
  check("build-check: a simulator that is shut down is a skip", simInstallAnswer("(domain=com.apple.CoreSimulator.SimError, code=405):\nUnable to lookup in current state: Shutdown").kind === "skip");
  const hollow = simInstallAnswer("(domain=IXUserPresentableErrorDomain, code=1):\nApp installation failed: Unable to Install “Demo”\nPlease try again later.\nDemo.app is missing its bundle executable. Please check your build settings");
  check("build-check: a build with no program in it is a failure", hollow.kind === "fail" && /missing its bundle executable/.test(hollow.why), JSON.stringify(hollow));

  const small = [el("StaticText", "Two walks", 3, [48, 504, 400, 60])], big = [el("StaticText", "Two walks", 3, [48, 504, 900, 160])];
  check("build-check: text that did not grow is noticed", sameWords(small, small, APP) && !sameWords(small, big, APP) && !sameWords(null, null, APP));

  const said = (params: Record<string, unknown>, store: "play" | "testflight") => { try { const v = wantedBuild(params, store); return `${v.name} ${v.code}`; } catch (e) { return (e as Error).message; } };
  check("build-check: the TestFlight build a job names", said({ app_name: "Meadow", version: "1.4.0", build: "52" }, "testflight") === "1.4.0 52");
  check("build-check: a TestFlight job says which build", /params\.version and params\.build/.test(said({ app_name: "Meadow" }, "testflight")));
  check("build-check: a TestFlight job says which app", /params\.app_name/.test(said({ version: "1.4.0", build: "52" }, "testflight")));
}
