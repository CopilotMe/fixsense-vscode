import * as vscode from "vscode";
import { execSync } from "child_process";

interface AnalysisResult {
  test_name: string;
  error_message: string;
  root_cause: string;
  suggested_fix: string;
  flakiness_score: number;
  confidence: string;
  status: string;
  agent_run: boolean;
  agent_success: boolean | null;
  agent_pr_url: string | null;
  created_at: string;
}

const diagnosticCollection = vscode.languages.createDiagnosticCollection("fixsense");
let statusBarItem: vscode.StatusBarItem;
let cachedAnalyses: AnalysisResult[] = [];

export function activate(context: vscode.ExtensionContext) {
  console.log("FixSense extension activated");

  // Status bar
  statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  statusBarItem.command = "fixsense.openDashboard";
  statusBarItem.text = "$(beaker) FixSense";
  statusBarItem.tooltip = "Click to open FixSense Dashboard";
  statusBarItem.show();
  context.subscriptions.push(statusBarItem);

  // Commands
  context.subscriptions.push(
    vscode.commands.registerCommand("fixsense.refresh", () => refreshAnalyses()),
    vscode.commands.registerCommand("fixsense.openDashboard", () => {
      const apiUrl = vscode.workspace.getConfiguration("fixsense").get<string>("apiUrl") || "https://fix-sense.com";
      vscode.env.openExternal(vscode.Uri.parse(`${apiUrl}/dashboard`));
    }),
    vscode.commands.registerCommand("fixsense.setApiKey", async () => {
      const key = await vscode.window.showInputBox({
        prompt: "Enter your FixSense API key",
        placeHolder: "Get it from fix-sense.com/dashboard/settings",
        password: true,
      });
      if (key) {
        await vscode.workspace.getConfiguration("fixsense").update("apiKey", key, vscode.ConfigurationTarget.Global);
        vscode.window.showInformationMessage("FixSense API key saved. Refreshing...");
        refreshAnalyses();
      }
    })
  );

  // Auto-refresh on file save
  context.subscriptions.push(
    vscode.workspace.onDidSaveTextDocument((doc) => {
      if (doc.fileName.match(/\.(spec|test)\.(ts|js|tsx|jsx)$/)) {
        refreshAnalyses();
      }
    })
  );

  // Initial fetch
  refreshAnalyses();
}

function getRepoName(): string | null {
  const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
  if (!workspaceFolder) return null;
  try {
    const url = execSync("git remote get-url origin", {
      cwd: workspaceFolder.uri.fsPath,
      encoding: "utf-8",
    }).trim();
    const match = url.match(/[:/]([^/]+\/[^/.]+?)(?:\.git)?$/);
    return match?.[1] || null;
  } catch {
    return null;
  }
}

async function refreshAnalyses() {
  const config = vscode.workspace.getConfiguration("fixsense");
  const apiKey = config.get<string>("apiKey");
  const apiUrl = config.get<string>("apiUrl") || "https://fix-sense.com";
  const enabled = config.get<boolean>("enabled") !== false;

  if (!enabled || !apiKey) {
    statusBarItem.text = "$(beaker) FixSense";
    statusBarItem.tooltip = apiKey ? "FixSense disabled" : "Click to set API key";
    statusBarItem.command = apiKey ? "fixsense.openDashboard" : "fixsense.setApiKey";
    diagnosticCollection.clear();
    return;
  }

  const repo = getRepoName();
  if (!repo) return;

  try {
    const response = await fetch(`${apiUrl}/api/analyses?repo=${encodeURIComponent(repo)}&limit=50`, {
      headers: { Authorization: `Bearer ${apiKey}` },
    });

    if (!response.ok) {
      console.error(`FixSense API error: ${response.status}`);
      return;
    }

    const data = await response.json() as { analyses?: AnalysisResult[] };
    cachedAnalyses = data.analyses || [];

    // Update status bar
    const failureCount = cachedAnalyses.filter((a) => a.status === "completed").length;
    statusBarItem.text = failureCount > 0
      ? `$(alert) FixSense: ${failureCount} failure(s)`
      : "$(check) FixSense: All clear";
    statusBarItem.tooltip = `${failureCount} recent failure analyses — Click to open dashboard`;

    // Update diagnostics
    updateDiagnostics();
  } catch (err) {
    console.error("FixSense fetch error:", err);
  }
}

function updateDiagnostics() {
  diagnosticCollection.clear();
  const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
  if (!workspaceFolder) return;

  // Group analyses by file
  const byFile = new Map<string, AnalysisResult[]>();
  for (const analysis of cachedAnalyses) {
    // Extract file path from test name (format: "file.test.ts > describe > test name")
    const filePart = analysis.test_name.split(" > ")[0];
    if (!filePart) continue;

    if (!byFile.has(filePart)) byFile.set(filePart, []);
    byFile.get(filePart)!.push(analysis);
  }

  // Create diagnostics per file
  for (const [filePath, analyses] of byFile) {
    // Try to find the file in workspace
    const files = vscode.workspace.findFiles(`**/${filePath}`, "**/node_modules/**", 1);
    files.then((uris) => {
      if (uris.length === 0) return;
      const uri = uris[0];

      const diagnostics: vscode.Diagnostic[] = analyses.map((a) => {
        const testName = a.test_name.split(" > ").slice(1).join(" > ") || a.test_name;
        const range = new vscode.Range(0, 0, 0, 0); // Line 0 — ideally we'd find the exact line

        const severity = a.flakiness_score >= 70
          ? vscode.DiagnosticSeverity.Information
          : vscode.DiagnosticSeverity.Warning;

        const diag = new vscode.Diagnostic(range, `${testName}: ${a.root_cause}`, severity);
        diag.source = "FixSense";
        diag.code = {
          value: `${a.flakiness_score}% flaky`,
          target: vscode.Uri.parse(`https://fix-sense.com/dashboard`),
        };

        // Rich hover content
        const message = [
          `**${testName}**`,
          "",
          `**Root Cause:** ${a.root_cause}`,
          "",
          `**Suggested Fix:** ${a.suggested_fix}`,
          "",
          `**Flakiness:** ${a.flakiness_score}/100 | **Confidence:** ${a.confidence}`,
          a.agent_pr_url ? `\n[View Fix PR](${a.agent_pr_url})` : "",
        ].join("\n");

        diag.message = message;
        return diag;
      });

      diagnosticCollection.set(uri, diagnostics);
    });
  }
}

export function deactivate() {
  diagnosticCollection.dispose();
  statusBarItem.dispose();
}
