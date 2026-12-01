import * as vscode from "vscode";
import * as fs from "fs";
import { join } from "path";

import { getFlivsExePath } from "../githubServerProvider";
import { ExtensionData } from "../extensionData";
import { TestManager, TestInfo } from "./testManager";
import { TelemetryReporterClient } from "../appInsightsClient";


interface TestSetting {
    name: string;
    filePath: string;
    tests: (string | TestNamePath)[];
}

interface TestNamePath {
    name: string;
    path: string;
    resultFile?: string;
}

/** Extra data stored per test-definition item (level 3 = individual test to run). */
interface DefinitionData {
    fcsFilePath: string;
    testPath: string;
    variablesFile?: string;
}

/** Data stored for a failed leaf test after a run, used by custom commands. */
interface FailData {
    result: string;
    expectation: string;
    variablesFile?: string;
    variableName?: string;
    message: string;
}

const RESULT_PREFIX = "( Result= ";
const EXPECTED_SUFFIX = ", Expected= ";

export class FcsTestController implements vscode.Disposable {

    private readonly controller: vscode.TestController;
    private readonly context: vscode.ExtensionContext;
    private readonly extData: ExtensionData;
    private readonly reporter: TelemetryReporterClient;
    private readonly disposables: vscode.Disposable[] = [];

    /** Maps TestItem.id → DefinitionData for runnable leaf test groups. */
    private readonly defData = new Map<string, DefinitionData>();

    /** Maps TestItem.id → FailData for leaf test items that failed. */
    private readonly failData = new Map<string, FailData>();

    constructor(context: vscode.ExtensionContext, extData: ExtensionData) {
        this.context = context;
        this.extData = extData;
        this.reporter = extData.reporter;

        this.controller = vscode.tests.createTestController("fcs-tests", "FCS Tests");
        this.disposables.push(this.controller);

        this.controller.resolveHandler = async (item) => {
            if (!item) {
                await this.loadAllTests();
            }
        };

        const runProfile = this.controller.createRunProfile(
            "Run",
            vscode.TestRunProfileKind.Run,
            (request, token) => this.runHandler(request, token),
            true
        );
        this.disposables.push(runProfile);

        // Watch *.tests.json for changes
        const watcher = vscode.workspace.createFileSystemWatcher("**/*.tests.json");
        this.disposables.push(
            watcher,
            watcher.onDidCreate(() => this.loadAllTests()),
            watcher.onDidChange(() => this.loadAllTests()),
            watcher.onDidDelete(() => this.loadAllTests()),
        );

        // Custom commands that have no native equivalent in Testing API
        this.disposables.push(
            vscode.commands.registerCommand("fcs-vscode.tesCopyResult",
                (item: vscode.TestItem) => this.copyResult(item, false)),
            vscode.commands.registerCommand("fcs-vscode.tesCopyResultClear",
                (item: vscode.TestItem) => this.copyResult(item, true)),
            vscode.commands.registerCommand("fcs-vscode.tesMessageToOutput",
                (item: vscode.TestItem) => this.messageToOutput(item)),
            vscode.commands.registerCommand("fcs-vscode.testUpdateExpectation",
                (item: vscode.TestItem) => this.updateExpectationFile(item)),
        );

        void this.loadAllTests();
    }


    // -----------------------------------------------------------------------
    // Test discovery
    // -----------------------------------------------------------------------

    private async loadAllTests(): Promise<void> {
        this.reporter.sendEvent("Test controller: loadAllTests");

        // Clear existing items and data maps
        this.controller.items.replace([]);
        this.defData.clear();
        this.failData.clear();

        const files = await vscode.workspace.findFiles("**/*.tests.json");
        if (!files || files.length === 0) {
            return;
        }

        for (const fileUri of files) {
            const wsFolder = vscode.workspace.getWorkspaceFolder(fileUri);
            if (!wsFolder) { continue; }

            let settings: TestSetting[] = [];
            try {
                const raw = fs.readFileSync(fileUri.fsPath, "utf-8");
                settings = JSON.parse(raw);
            } catch {
                vscode.window.showWarningMessage("Error in test definition file:\n" + fileUri.fsPath);
                continue;
            }

            if (!settings || settings.length === 0) { continue; }

            // One group TestItem per JSON file
            const fileItem = this.controller.createTestItem(
                fileUri.fsPath,
                fileUri.fsPath.replace(wsFolder.uri.fsPath, "").replace(/^[/\\]/, ""),
                fileUri
            );
            fileItem.canResolveChildren = true;

            for (const setting of settings) {
                const fcsFilePath = join(wsFolder.uri.fsPath, setting.filePath);
                const groupId = `${fileUri.fsPath}::${setting.name}`;

                const groupItem = this.controller.createTestItem(
                    groupId,
                    setting.name,
                    vscode.Uri.file(fcsFilePath)
                );
                groupItem.canResolveChildren = true;

                for (const t of setting.tests) {
                    const testName = typeof t === "string" ? t : t.name;
                    const testPath = typeof t === "string" ? t : t.path;
                    const resultFile = (typeof t !== "string" && t.resultFile)
                        ? join(wsFolder.uri.fsPath, t.resultFile)
                        : undefined;

                    const defId = `${groupId}::${testPath}`;
                    const defItem = this.controller.createTestItem(
                        defId,
                        testName,
                        vscode.Uri.file(fcsFilePath)
                    );

                    this.defData.set(defId, { fcsFilePath, testPath, variablesFile: resultFile });
                    groupItem.children.add(defItem);
                }

                fileItem.children.add(groupItem);
            }

            this.controller.items.add(fileItem);
        }
    }


    // -----------------------------------------------------------------------
    // Test runner
    // -----------------------------------------------------------------------

    private async runHandler(
        request: vscode.TestRunRequest,
        token: vscode.CancellationToken
    ): Promise<void> {
        this.reporter.sendEvent("Test controller: run");

        const run = this.controller.createTestRun(request);

        // Collect definition items to run
        const defsToRun: vscode.TestItem[] = [];

        if (request.include) {
            for (const item of request.include) {
                this.collectDefs(item, defsToRun);
            }
        } else {
            // Run all
            this.controller.items.forEach(item => this.collectDefs(item, defsToRun));
        }

        for (const defItem of defsToRun) {
            if (token.isCancellationRequested) { break; }

            const data = this.defData.get(defItem.id);
            if (!data) { continue; }

            run.started(defItem);

            const fliPath = getFlivsExePath(this.context, "flivs.exe");
            const manager = new TestManager(data.fcsFilePath, fliPath, this.extData);

            const started = await manager.startConnection();
            if (!started) {
                run.errored(defItem, new vscode.TestMessage("Failed to start test server (flivs.exe)."));
                manager.dispose();
                continue;
            }

            const startTime = Date.now();
            const response = await manager.executeTests(data.testPath);
            const elapsedMs = Date.now() - startTime;

            manager.dispose();

            if (!response) {
                run.errored(defItem, new vscode.TestMessage("Unknown error — no response from test server."), elapsedMs);
                continue;
            }

            // Recursively report results from the TestInfo tree
            this.reportResults(run, defItem, response, data.variablesFile, elapsedMs);
        }

        run.end();
    }

    /** Recursively walk a TestItem subtree and collect definition-level items. */
    private collectDefs(item: vscode.TestItem, out: vscode.TestItem[]): void {
        if (this.defData.has(item.id)) {
            out.push(item);
            return;
        }
        item.children.forEach(child => this.collectDefs(child, out));
    }

    private reportResults(
        run: vscode.TestRun,
        defItem: vscode.TestItem,
        info: TestInfo,
        variablesFile: string | undefined,
        elapsedMs: number
    ): void {
        // Drop results of a previous run for this item
        this.failData.delete(defItem.id);

        if (!info.Items || info.Items.length === 0) {
            // Leaf test
            if (info.IsOk) {
                run.passed(defItem, elapsedMs);
            } else {
                const failData = this.parseFailData(info, variablesFile);
                this.failData.set(defItem.id, failData);

                const msg = new vscode.TestMessage(info.Message ?? "Test failed.");
                if (failData.expectation && failData.result) {
                    msg.expectedOutput = failData.expectation;
                    msg.actualOutput = failData.result;
                }
                run.failed(defItem, msg, elapsedMs);
            }
            return;
        }

        // Non-leaf: (re)create child test items dynamically within the run.
        // Replace children so results of previous runs don't accumulate.
        const childItems = info.Items.map((childInfo, index) => {
            const childId = `${defItem.id}::run::${index}`;
            const childName = this.parseTestName(childInfo.Name);
            return this.controller.createTestItem(childId, childName, defItem.uri);
        });
        defItem.children.replace(childItems);

        info.Items.forEach((childInfo, index) => {
            const childItem = childItems[index];
            const childId = childItem.id;
            const childVariable = this.parseVariableName(childInfo.Name);

            run.started(childItem);
            this.reportResults(run, childItem, childInfo, variablesFile, 0);

            // Patch variableName into stored failData
            if (childVariable) {
                const stored = this.failData.get(childId);
                if (stored) {
                    stored.variableName = childVariable;
                }
            }
        });

        // Report parent item based on children
        const allOk = info.IsOk;
        if (allOk) {
            run.passed(defItem, elapsedMs);
        } else {
            run.failed(defItem, new vscode.TestMessage(info.Message ?? "Some tests failed."), elapsedMs);
        }
    }


    // -----------------------------------------------------------------------
    // Helpers
    // -----------------------------------------------------------------------

    private parseTestName(rawName: string): string {
        const parts = rawName.split("|");
        return parts.length >= 2 ? parts[1].trim() : rawName;
    }

    private parseVariableName(rawName: string): string | undefined {
        const parts = rawName.split("|");
        return parts.length >= 3 ? parts[2].trim() : undefined;
    }

    private parseFailData(info: TestInfo, variablesFile: string | undefined): FailData {
        const msg = info.Message ?? "";
        const expectationIdx = msg.indexOf(EXPECTED_SUFFIX);

        if (expectationIdx !== -1) {
            const parts = msg.split(EXPECTED_SUFFIX);
            if (parts.length === 2) {
                const result = parts[0].substring(RESULT_PREFIX.length).trim();
                const expectation = parts[1].substring(0, parts[1].length - 1).trim();
                return { result, expectation, variablesFile, message: msg };
            }
        }

        return { result: "", expectation: "", variablesFile, message: msg };
    }


    // -----------------------------------------------------------------------
    // Custom commands
    // -----------------------------------------------------------------------

    private copyResult(item: vscode.TestItem, clear: boolean): void {
        const data = this.failData.get(item.id);
        if (!data || !data.result) { return; }

        if (clear) {
            this.reporter.sendEvent("Test controller: copyResultClear");
            vscode.env.clipboard.writeText(data.result.replace(/\s/g, ""));
        } else {
            this.reporter.sendEvent("Test controller: copyResult");
            vscode.env.clipboard.writeText(data.result);
        }
    }

    private messageToOutput(item: vscode.TestItem): void {
        const data = this.failData.get(item.id);
        if (!data || !data.message) { return; }

        this.reporter.sendEvent("Test controller: messageToOutput");
        const outChan = this.extData.getOutputChannel(this.extData.defaultOutpuChannelName);
        outChan.show(this.extData.preserveFocusInOutput);
        outChan.appendLine("[IntFli.ErrorMessage]: " + data.message);
    }

    private updateExpectationFile(item: vscode.TestItem): void {
        const data = this.failData.get(item.id);

        const outChan = this.extData.getOutputChannel(this.extData.defaultOutpuChannelName);
        outChan.show(this.extData.preserveFocusInOutput);

        if (!data || !data.variablesFile || !data.variableName) {
            outChan.appendLine(
                "Undefined variable name or result file: var: " + data?.variableName +
                ", file: " + data?.variablesFile
            );
            return;
        }

        const variable = data.variableName;
        const file = data.variablesFile;

        if (!fs.existsSync(file)) {
            outChan.appendLine("MISSING the test result file: " + file);
            return;
        }

        const openEditorIndex = vscode.window.visibleTextEditors.findIndex(
            e => e.document.fileName === file
        );
        if (openEditorIndex !== -1) {
            outChan.appendLine("FIRST CLOSE the test result file: " + file);
            return;
        }

        const fileData = fs.readFileSync(file, "utf-8");
        const eol = fileData.indexOf("\r\n") !== -1 ? "\r\n" : "\n";
        const lines = fileData.replace(/\r\n/g, "\n").split("\n");

        const lineStart = lines.findIndex(l => l.startsWith(variable));
        let lineEndRelative = lines.slice(lineStart).findIndex(l => l.trim() === "");
        if (lineEndRelative === -1) {
            lineEndRelative = lines.length - lineStart;
        }

        const resultLines = data.result?.replace(/\r\n/g, "\n").split("\n");
        if (!(resultLines && resultLines.length > 0)) { return; }

        resultLines[0] = variable + " = " + resultLines[0];
        lines.splice(lineStart, lineEndRelative, resultLines.join(eol));

        fs.writeFileSync(file, lines.join(eol), { encoding: "utf-8" });
        outChan.appendLine(`UPDATED: ${variable} in ${file}`);
    }


    // -----------------------------------------------------------------------
    // Disposable
    // -----------------------------------------------------------------------

    public dispose(): void {
        for (const d of this.disposables) {
            d.dispose();
        }
    }
}
