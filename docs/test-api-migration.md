# Migrace testů na VS Code Testing API

## Kontext
Rozšíření `fcs-vscode` má vlastní implementaci spouštění testů v `src/testTree/`, která vznikla před tím, než VS Code přidalo nativní Testing API (`vscode.tests`). Cílem je tuto funkcionalitu přemigrovat na nativní API.

## Stávající architektura (`src/testTree/`)

- **`testTree.ts`** — registruje custom `TreeView` (`fcstesttree`) a vlastní příkazy (evaluate, reload, compare, copy, update)
- **`testTreeProvider.ts`** — `vscode.TreeDataProvider<TestNode>`, čte `*.tests.json`, řídí stav uzlů, volá `TestManager`
- **`testManager.ts`** — JSON-RPC klient k `flivs.exe`, metody `startConnection()`, `executeTests(path)`; **tento soubor se nemění**

Definice testů se čtou z `*.tests.json` souborů ve workspace (formát: pole `{ name, filePath, tests[] }`).

## Plán migrace

### 1. Nový soubor `src/testTree/fcsTestController.ts`
Nahrazuje `testTree.ts` + `testTreeProvider.ts`.

```ts
vscode.tests.createTestController("fcs-tests", "FCS Tests")
```

- `controller.resolveHandler` — lazy load testů z `*.tests.json` (nahrazuje `loadRootTests` + `getChildren`)
- `controller.createRunProfile("Run", TestRunProfileKind.Run, runHandler)` — nahrazuje příkaz `tesEvaluateTests`
- `runHandler` — volá `TestManager.executeTests()`, mapuje `TestInfo` → `TestRun` stavy:
  - `run.passed(item)` / `run.failed(item, new TestMessage(...))` / `run.errored(...)`
  - Pro neúspěšné testy: `TestMessage.expectedOutput` + `TestMessage.actualOutput` → **nativní diff** (nahrazuje `compareValues` + vlastní diff příkaz)

### 2. File watcher
```ts
workspace.createFileSystemWatcher("**/*.tests.json")
```
Nahrazuje manuální refresh (`tesReloadTests`) — při změně souboru se testy automaticky aktualizují.

### 3. Zachované funkce jako vlastní příkazy
Tyto akce nemají přímý ekvivalent v Testing API, zachovat jako příkazy v context menu přes `TestItem.tags`:
- `testUpdateExpectation` — uložení nového expected výsledku do souboru
- `tesMessageToOutput` — výpis chyby do output channel
- `tesCopyResult` / `tesCopyResultClear` — kopírování výsledku

### 4. `package.json` změny
- **Odebrat:** `contributes.views.fcstesttree`, view container, příkazy `tes*` (ty co nahrazuje nativní UI)
- **Zachovat/přidat:** příkazy `testUpdateExpectation`, `tesMessageToOutput`, `tesCopyResult*` jako context menu ve `test/item/context`
- Zkontrolovat `activationEvents` — přidat `onStartupFinished` nebo `onCommand`

### 5. `extension.ts`
- Odebrat registraci `TestTree`
- Přidat registraci `FcsTestController`

## Co se NEMĚNÍ
- `testManager.ts` — RPC vrstva k `flivs.exe` zůstává beze změny
- Formát `*.tests.json` souborů zůstává stejný
- `TestInfo` interface zůstává

## Mapování TestInfo → TestItem hierarchie
```
TestSetting (root)           → TestItem (id = filePath)
  TestNamePath (definition)  → TestItem (id = filePath + "|" + path)
    TestInfo.Items (results) → TestItem (dynamicky za běhu přes TestRun)
```

## Priorita
Střední — funkčnost se nezlepšuje, ale UX se sjednotí s ostatními rozšířeními.
Prerekvizita: VS Code ≥ 1.59 (Testing API je stabilní od 1.59).
