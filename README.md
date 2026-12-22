# SketchUp MCP

**English** | [Tiếng Việt](README.vi.md)

![SketchUp MCP: ask in plain language and the AI works in your SketchUp model](docs/images/hero.png)

SketchUp MCP lets Claude work directly in the SketchUp model you have open. Ask in plain language, in any language, and Claude reads the model, runs quantity takeoffs by tag or material, models geometry, assigns materials and tags, takes screenshots to check its own work, and exports images and files. It ships as a Claude Desktop extension (`.mcpb`) that runs on the Node.js built into Claude Desktop, plus a small Ruby extension for SketchUp (the **SU MCP Bridge**). You do not need to install Python or Node.js.

Current version: **1.10.0** - [download it from Releases](https://github.com/2ez4gcx/sketchup-mcp/releases/latest). Also listed in the official [MCP Registry](https://registry.modelcontextprotocol.io/v0.1/servers?search=io.github.2ez4gcx/sketchup-mcp) as `io.github.2ez4gcx/sketchup-mcp`.

## Features

40 tools, all working in millimetres (areas in m², volumes in m³, angles in degrees, Z up):

| Group | Tools |
|---|---|
| Read & statistics | `ping`, `model_info`, `list_tags`, `list_components`, `list_materials`, `selection_info`, `quantity_takeoff`, `interior_takeoff`, `check_model`, `check_design` |
| Modelling & editing | `create_box`, `create_shape` (polygon + pushpull), `create_lines`, `insert_component`, `insert_furniture`, `furnish_room`, `transform_entities`, `set_material`, `set_tag`, `setup_tags`, `make_group`, `create_room`, `purge_unused`, `delete_entities`, `select_entities`, `undo` |
| Views, images & files | `set_view`, `create_scenes`, `screenshot`, `export_png`, `export_file`, `export_for_render`, `export_web_walk`, `plan_symbols`, `elevation_symbols`, `save_model`, `open_model`, `new_model` |
| Ruby scripting | `run_ruby` |
| Setup | `install_sketchup_bridge` |

Highlights:

- **Professional tags**: Claude tags what it models like a finish schedule, `CODE-NN description` (for example `FL-01 Engineered oak floor 12mm`, `WL-02 Walnut veneer panel`, `CL-01 Gypsum flat ceiling`): one tag per specification, so one tag is one line of the bill of quantities. Codes cover floors (`FL`), skirting (`SK`), wall finishes (`WL`), partitions (`PA`), ceilings (`CL`), cornices (`CO`), doors (`DR`), windows (`WN`), glass (`GL`), built-in joinery (`JN`), furniture (`FN`), lighting (`LT`), sanitary ware (`SN`), equipment (`EQ`), curtains (`CU`), decor (`DE`), existing structure (`EX`) and reference (`RF`). Each tag goes into a folder for its category (SketchUp 2021+) with a category color, shown by *Color by tag* in the Tags panel. A tag scheme already in the model is followed instead.
- **Interior bill of quantities** (`interior_takeoff`): one row per tag with the unit its category needs, measured on the real surfaces of the model. Floors: the surfaces looking up plus the risers and platform fronts between them (a stair is treads and risers). Ceilings: the undersides plus the drops of stepped ceilings and the exposed sides of box bulkheads, sloped parts at their real area. Wall finishes: one side of each wall panel plus its returns and reveals (niche sides, panels turned into an opening, heads and sills); partitions and glass: one side. Skirting and cornices in metres, at their real length (runs with returns or made with Follow Me, boards running up a stair). Curtains in width x height, existing structure in m³, everything else by count. Every area row shows its workings: gross, the openings deducted, the vertical parts or reveals added. `rules: "vn"` applies Vietnamese practice (openings under 0.25 m² are not deducted, three decimals); the threshold and the decimals can also be set one by one, and `surfaces: "main"` leaves the vertical parts and reveals out. Rooms add up to the row. Warnings: geometry in no tagged object, a whole room drawn as one box, objects on hidden tags, a finish drawn twice in the same place, a door standing in a wall that is not cut. Cross-checks compare floor and ceiling per room, and what `create_room` built with what is measured now. It can save the table as a CSV file for Excel. `compare_with` takes the CSV of an earlier takeoff and lists what changed since: lines added, removed, larger or smaller, per line and per room, also as columns in the new CSV.
- **Quantities by room**: put each room's objects in a named group without a tag (for example `Living room`; nested groups give `Level 2 / Bedroom 1`), and `by_room` splits every line by room. The CSV then has one column per room next to the total. `make_group` builds the room groups.
- **Rooms in one step** (`create_room`): give the outline of a room (the bare inner face of its walls), its height and its finishes, and Claude builds the floor finish, one wall-finish panel per wall with the doors and windows cut through, the ceiling board, the skirting (interrupted at doors) and the door leaves and glass panes, each tagged and named, inside a room group. Every wall panel follows its wall, so angled rooms are measured and checked correctly. A feature wall can take another finish, an open side can be left without a wall, and an opening can have a reveal depth: its jambs, head and sill are then lined with the wall finish.
- **Model health check** (`check_model`, `purge_unused`): geometry outside groups or without a tag, raw faces carrying tags, inside-out solids and faces turned different ways, stacked duplicate copies (they double quantities), loose and tiny edges, unused components/materials/tags, heavy textures and components, hidden objects, tags without a standard code. `purge_unused` cleans up, keeping the empty standard tags made with `setup_tags`.
- **Documentation scenes** (`create_scenes`): furniture plan, reflected ceiling plan (same orientation as the plan, with walls and openings for reference), floor finish plan, four elevations and an eye-level view per room, and plans per level when rooms are grouped into levels. The section planes sit on a hidden tag of their own (they still cut) and the ceiling plan gets a style of its own with your display settings and X-ray. Re-running replaces the scenes it made for the same kinds and rooms; your own scenes, view, style and tags are left as they were. Scene names can be in any language.
- **A room furnished in one step** (`furnish_room`), for people who are not designers: say what the room is (living, dining, kitchen, bedroom, master bedroom, bathroom, study), give its corners, its door and its windows, and the furniture is chosen, sized and placed by layout rules — the bed head on a wall without a door where one fits, the sofa facing the TV, a metre kept free in front of each door, nothing tall in front of a window, curtains at the windows. It shows the plan and its assumptions first, and builds when you agree. Five styles set the colours: modern warm, Scandinavian, Japandi, dark luxury, Indochine.
- **Detailed furniture** (`insert_furniture`, 23 pieces): beds, nightstands, wardrobes, dining tables and chairs, kitchen units with sink, hob and fridge, islands, TV units, rugs, lamps, toilets, vanities, showers, desks, curtains and wall art, and from 1.5: a track-arm sofa with cushions and pillows, a swivel lounge chair, a round glass coffee table, a ficus in a pot and scatter pillows, built from smooth meshes to the size you give, each one tagged item.
- **Export for rendering** (`export_for_render`): an OBJ with its textures (materials that faces inherit from their group are kept), the cameras of your scenes and the light fittings (tag LT) as JSON, and a script that builds the scene in Blender with Cycles.
- **Furniture as 2D plan symbols** (`plan_symbols`): the pieces of the model become CAD blocks, one symbol per kind of piece and one insert per piece (point, rotation, mirrored or not), written as a DXF or as JSON for [AutoCAD MCP](https://github.com/2ez4gcx/autocad-mcp). Each symbol is the real top view: the outline (not a bounding box), the edges seen from above, and the cut lines of pieces higher than the plan cut. It only reads the model and needs no tags or names, so it also works on models other people built: a chair made of groups named after materials is one piece, copies that are no longer one definition share a symbol even when turned or mirrored, and pieces that differ by a few millimetres do too. A picture of the result comes back in the chat. Pieces without a name get one guessed from their parts or their shape, marked as a guess, and you can give your own names without changing the model. `building: true` adds the walls, columns, doors and glass cut at the plan height, with the position and width of each door; walls that touch become one closed outline, ready for a hatch.
- **Reflected ceiling plan** (`plan_symbols` with `ceiling: true`): the lights, air grilles, sprinklers, detectors and other things on the ceiling as blocks with their numbers, on CAD layers by trade (lights, ventilation, sprinklers, alarms), the outlines and steps of the ceiling, and the height of each part of it. Things that differ in kind or in tag never share a block. Rooms without a ceiling of their own show the underside of the floor above. It lies over the floor plan (not mirrored).
- **Interior elevations** (`elevation_symbols`): the same pieces seen from one side, as blocks and inserts placed along the wall and at their height, listed from the back to the front. Lines hidden by a piece in front are left out: a piece hidden in part gets a block of its own with the lines in sight (`trim_hidden: false` keeps every piece whole). A glass or shower screen hides nothing; other glass, such as a glass door in a cabinet, counts as solid.
- **A web page to walk through** (`export_web_walk`): a folder with the model as glTF and a viewer (three.js) that needs no installation. The visitor walks in first person on a computer or a phone, stops at walls and furniture, opens doors, and jumps to the views you made as scenes. With Blender installed, `bake: true` adds soft shadows and bounced light. The page must be served over http, and anyone who can open it can download the model.
- **Design checks** (`check_design`): clear ceiling height per room and under bulkheads, overall door size, furniture clashing with walls, tight passages, furniture in a door swing zone (sliding doors skipped) and the kitchen work triangle. The limits are common reference values, not a building-code check: set them to your project's rules.
- **Quantity takeoff by tag or material**: walks the whole model (or only the selection) and totals face area, face count, edge length, solid volume and component instance counts. Untagged or unpainted entities inherit the tag or material of their parent group.
- **Screenshot that restores your view**: Claude sees the viewport image directly. When it asks for a specific view (iso, top, front...), the camera changes only for the capture, and your own view comes back afterwards.
- **`run_ruby` as one undo step**: when no dedicated tool fits, Claude can run Ruby API code. The whole snippet is a single Undo step. On an error the partial changes are rolled back, and the message points to the line in the snippet.
- **Every model edit is one Undo step**, named `MCP: ...` in SketchUp's Edit menu, so <kbd>Ctrl</kbd>+<kbd>Z</kbd> always takes back exactly one Claude action.
- **`install_sketchup_bridge`**: Claude installs or updates the Ruby bridge itself. It copies the files into the Plugins folder of every SketchUp version that has been opened at least once (`dry_run` only reports what it would do).
- **Safe defaults**: an existing material keeps its color unless Claude passes `update_existing=true`. `delete_entities` only deletes by explicit id, never by selection. After a timeout, the error tells Claude whether the command may already have run, so it does not repeat the edit and create duplicate geometry.
- **Version check**: `ping` shows which model Claude is controlling and warns when the bridge in SketchUp is older than the one bundled in the extension.
- **SketchUp menu** (*Extensions > SU MCP Bridge*): `Start server`, `Stop server`, `Status`, `Open log file`, `Change port...`.

## Demo

![A pavilion built step by step through the SketchUp MCP tools](docs/images/demo.gif)

This demo pavilion was built entirely through the MCP tools (`create_box`, `create_shape`, `run_ruby`, `set_material`, `set_tag`), then checked with `screenshot` and `quantity_takeoff` - 82 tool calls in total.

## How it works

```
Claude Desktop
    |  MCP over stdio
    v
sketchup-mcp-1.10.0.mcpb        Node.js MCP server, runs on the Node built into Claude Desktop
    |  one JSON request per command, TCP 127.0.0.1:9876 (localhost only)
    v
SU MCP Bridge                  Ruby extension inside SketchUp, starts with SketchUp
    |  SketchUp Ruby API
    v
the open SketchUp model
```

## Requirements

- **Claude Desktop** (a current version, with *Settings > Extensions*), signed in to a Claude account.
- **SketchUp 2017 or later** (desktop). Tested on SketchUp 2021 and 2023. Each SketchUp version must have been opened at least once before you install the bridge.
- **Windows 10/11**: tested. **macOS**: untested (the extension is packaged for macOS and the installer knows the macOS Plugins folder, but it has not been tried on a Mac).
- To build from source only: Node.js 18 or later and npm.

## Download

Get the files from the [latest release](https://github.com/2ez4gcx/sketchup-mcp/releases/latest):

| File | What it is |
|---|---|
| `sketchup-mcp-1.10.0.mcpb` | Claude Desktop extension (the main download) |
| `su_mcp-1.10.0.rbz` | SketchUp plugin (SU MCP Bridge), only needed for a manual install |
| `SketchUpMCP_v1.10.0.zip` | Everything: extension, plugin, user guides (HTML + PDF, English and Vietnamese), sample prompts, changelog, license |
| `SketchUp-MCP-Guide-1.10.0.pdf` | The English user guide on its own |

## Install

1. **Install the extension in Claude Desktop.** Open *Settings > Extensions*, then drag and drop `sketchup-mcp-1.10.0.mcpb` into the window, or click *Advanced settings > Install Extension...* and pick the file. Click *Install*. The build is not code-signed, so Claude Desktop may warn that the extension is unsigned: only install a file from this project's [releases](https://github.com/2ez4gcx/sketchup-mcp/releases/latest) or one you built yourself. On the Microsoft Store version of Claude, double-clicking a `.mcpb` file does not open it, so install it through Settings.
2. **Install the SU MCP Bridge in SketchUp.** In a new chat, ask Claude:
   > Install SU MCP Bridge in SketchUp

   Claude calls `install_sketchup_bridge` (click *Allow*) and lists the SketchUp versions it updated. Or install it manually: *Extensions > Extension Manager > Install Extension* (SketchUp 2017-2020: *Window > Extension Manager*), then pick `su_mcp.rbz`. The plugin is not digitally signed. If SketchUp refuses to load it, set the Extension Loading Policy (gear icon in Extension Manager) to *Approve Unidentified Extensions*, if your IT policy allows it.
3. **Fully quit SketchUp and reopen it.** Then check *Extensions > SU MCP Bridge > Status*. It should show `SU MCP Bridge v1.10.0: RUNNING on 127.0.0.1:9876`. Finally, ask Claude "Ping SketchUp".

Options are under *Settings > Extensions > SketchUp MCP > Configure*: the bridge port (default 9876) and the timeout per command (default 120 s; raise it for takeoffs on large models). If you change the port, change it in SketchUp too (*Extensions > SU MCP Bridge > Change port...*) and restart SketchUp.

To update, install the new `.mcpb` over the old one (your settings are kept), ask Claude to install the bridge again, and restart SketchUp. Always update both parts.

Sample prompts: [`mcpb/release-docs/en/SAMPLE_PROMPTS.txt`](mcpb/release-docs/en/SAMPLE_PROMPTS.txt). The full user guide (HTML and PDF) is in the release zip (`GUIDE_EN.html` / `GUIDE_EN.pdf`) and attached to each release; its source is [`mcpb/release-docs/en/GUIDE.html`](mcpb/release-docs/en/GUIDE.html).

## Other MCP clients

The `.mcpb` one-click install is specific to Claude Desktop, but the server is a standard MCP server over stdio, so any
client that can launch local MCP servers can use it. Outside Claude Desktop you need **Node.js 18 or later** on your PATH.

**1. Get the server.** The `.mcpb` file is a zip archive. Extract it to a folder of your choice, for example with the
`tar` that ships with Windows 10/11, in Command Prompt or PowerShell (the `tar` of Git Bash cannot read it). You can also rename
the file to `.zip` and use *Extract All*:

```bat
mkdir C:\Tools\sketchup-mcp
tar -xf sketchup-mcp-1.10.0.mcpb -C C:\Tools\sketchup-mcp
```

The server is then `C:/Tools/sketchup-mcp/server/index.mjs` (use forward slashes in configs). The folder also contains
the bridge files, so `install_sketchup_bridge` works from any client. You can also build it from source
(`mcpb/dist/bundle/server/index.mjs`).

**2. Register it in your client** (snippets below). Optional environment variables: `SKETCHUP_MCP_PORT` (default 9876)
and `SKETCHUP_MCP_TIMEOUT` (seconds per command, default 120). If your client has its own tool-call timeout, set it
above `SKETCHUP_MCP_TIMEOUT`.

**3. Install the bridge** as in [Install](#install) step 2-3 (ask the assistant to run `install_sketchup_bridge`, or use
`su_mcp.rbz`), then restart SketchUp.

| Client | How | Status |
|---|---|---|
| Claude Desktop | `.mcpb` extension | Tested |
| Claude Code | `claude mcp add` / `.mcp.json` | Tested (tool calls, screenshot image seen by the model) |
| Cursor | `mcp.json` | Config from official docs, not tested yet |
| VS Code (GitHub Copilot agent mode) | `mcp.json` | Config from official docs, not tested yet |
| Windsurf / Devin Desktop | `mcp_config.json` | Config from official docs, not tested yet |
| OpenAI Codex CLI and the ChatGPT desktop app (Codex mode) | `config.toml` | Config from official docs, not tested yet |
| Google Gemini CLI | `settings.json` | Config from official docs, not tested yet |
| ChatGPT on the web (chatgpt.com) | - | **Not supported**: it only connects to remote MCP servers over public HTTPS |

Screenshots are returned as MCP images, so the model must support image input to "see" them. Tool descriptions are
written for any model, but tool-use quality varies between models. If another SketchUp MCP server is already registered
under the name `sketchup`, give this one another name (e.g. `sketchup-node`) to avoid duplicate tools.

<details>
<summary><b>Claude Code</b></summary>

```bat
claude mcp add sketchup --scope user -e SKETCHUP_MCP_TIMEOUT=120 -- node C:/Tools/sketchup-mcp/server/index.mjs
claude mcp list
```

Put the server name before `-e` (an argument right after `-e` is read as another `KEY=value`). Use `--scope project` to
write a shared `.mcp.json` in the current folder instead (Claude Code asks for approval before using it).
</details>

<details>
<summary><b>Cursor</b> - <code>%USERPROFILE%\.cursor\mcp.json</code> (all projects) or <code>.cursor\mcp.json</code> (one project)</summary>

```json
{
  "mcpServers": {
    "sketchup": {
      "type": "stdio",
      "command": "node",
      "args": ["C:/Tools/sketchup-mcp/server/index.mjs"],
      "env": { "SKETCHUP_MCP_TIMEOUT": "120" }
    }
  }
}
```
</details>

<details>
<summary><b>VS Code</b> (GitHub Copilot agent mode) - <code>.vscode\mcp.json</code> or the user <code>mcp.json</code> (<i>MCP: Open User Configuration</i>)</summary>

Note the top-level key is `servers`, not `mcpServers`:

```json
{
  "servers": {
    "sketchup": {
      "type": "stdio",
      "command": "node",
      "args": ["C:/Tools/sketchup-mcp/server/index.mjs"],
      "env": { "SKETCHUP_MCP_TIMEOUT": "120" }
    }
  }
}
```
</details>

<details>
<summary><b>Windsurf / Devin Desktop</b> - <code>%APPDATA%\devin\mcp_config.json</code> (older Windsurf: <code>%USERPROFILE%\.codeium\windsurf\mcp_config.json</code>)</summary>

```json
{
  "mcpServers": {
    "sketchup": {
      "command": "node",
      "args": ["C:/Tools/sketchup-mcp/server/index.mjs"],
      "env": { "SKETCHUP_MCP_TIMEOUT": "120" }
    }
  }
}
```
</details>

<details>
<summary><b>OpenAI Codex CLI / ChatGPT desktop app (Codex mode)</b> - <code>%USERPROFILE%\.codex\config.toml</code></summary>

Both use the same file; in the ChatGPT desktop app you can also add it under *Settings > MCP servers > STDIO*.
Codex stops a tool call after 60 s by default, so raise `tool_timeout_sec`:

```toml
[mcp_servers.sketchup]
command = "node"
args = ["C:/Tools/sketchup-mcp/server/index.mjs"]
tool_timeout_sec = 180

[mcp_servers.sketchup.env]
SKETCHUP_MCP_TIMEOUT = "120"
```

Or: `codex mcp add sketchup --env SKETCHUP_MCP_TIMEOUT=120 -- node C:/Tools/sketchup-mcp/server/index.mjs`
(then add `tool_timeout_sec` by hand).
</details>

<details>
<summary><b>Google Gemini CLI</b> - <code>%USERPROFILE%\.gemini\settings.json</code> (or <code>.gemini\settings.json</code> in a project)</summary>

```json
{
  "mcpServers": {
    "sketchup": {
      "command": "node",
      "args": ["C:/Tools/sketchup-mcp/server/index.mjs"],
      "env": { "SKETCHUP_MCP_TIMEOUT": "120" }
    }
  }
}
```

Or: `gemini mcp add -s user -e SKETCHUP_MCP_TIMEOUT=120 sketchup node C:/Tools/sketchup-mcp/server/index.mjs`.
For personal Google accounts, Gemini CLI has been replaced by Antigravity CLI, which uses its own MCP config file.
</details>

**ChatGPT on the web** cannot start local programs; it would need this server exposed on a public HTTPS endpoint.
That is not recommended: `run_ruby` executes arbitrary Ruby inside SketchUp, and the bridge is made for programs on your own computer.
Use the ChatGPT desktop app (Codex mode) instead.

## Known limits of the bill of quantities

The takeoff measures what is drawn. It cannot know what was left out or drawn in the wrong place, so check the quantities against the drawings before you use them. Known limits:

- **Openings** are found from the outline of a piece. A patch at the edge of a wall, or two projections on the same side, can be read as an opening. An opening crossed by a panel joint is not listed in the workings (the quantity itself stays right).
- **Exposed sides** (the side of a box bulkhead, the front of a platform) count when nothing lies within 50 mm in front of them and the space in front is over a floor. The edge of a floor layer up to 100 mm thick (a thick finish, a low platform) counts only when it stands over a finished floor (a tag with code FL). At most 4000 sides are tested per takeoff; the result says how many were skipped.
- **Walls that turn** (curved, segmented, an L or a U), drawn as one solid of one thickness, are measured by their two long sides: the side that looks into the room for a wall finish, the mean of both for a partition. Where the two sides cannot be told apart the piece is measured as half of its vertical faces, or not at all when it is as thick as a room; the row says so.
- **Rooms with the same name** are one room when their groups overlap; a floor, a ceiling or a single wall in a group of its own goes with the room it belongs to. In different places, or on different storeys, they are kept apart as `Bedroom` and `Bedroom (2)`, with a warning.
- **Comparing two takeoffs** (`compare_with`) finds a line again by its tag, then by its number (`LT-05` with another description). Take both with the same rules; the result warns when they differ, and lists the quantities it cannot read in a file that was edited.
- The new measuring engine has been tested on SketchUp 2023 for Windows only.

## Safety notes

- **Localhost only.** The bridge listens on `127.0.0.1`, so other machines on the network cannot connect. Since 1.7 every command must carry an access token that the bridge writes at start into its plugin folder (`token_<port>.txt`), which only your Windows or macOS account can read, so other accounts on the same computer cannot send commands. Programs running under your own account can read that file, as they can read your other files. To stop the bridge for the current session, use *Extensions > SU MCP Bridge > Stop server* (it starts again with SketchUp). A bridge 1.7 needs a server 1.7: always update both parts.
- **`run_ruby` can be turned off.** In Claude Desktop: *Settings > Extensions > SketchUp MCP > Allow run_ruby* (the tool disappears; other clients: set `SKETCHUP_MCP_RUN_RUBY=false`). In SketchUp: *Extensions > SU MCP Bridge > Allow Ruby code (run_ruby)*. Turn it off when you open models from people you do not know: names inside a model are text the AI reads.
- **Keep approvals on.** Claude Desktop asks before each tool call. Do not choose "Always allow" for `run_ruby`, `delete_entities`, `undo`, `save_model`, `open_model`, `new_model`, `export_file`, `export_png`, `export_for_render`, `interior_takeoff`, `purge_unused` or `create_scenes` (they write files; an existing file is replaced only when the tool is called with `overwrite=true`, and `export_for_render` likewise).
- **`run_ruby` executes arbitrary Ruby** inside SketchUp, with your user's permissions and no time limit. Read the code before you allow it. An infinite loop freezes SketchUp, and you would have to close it from Task Manager and lose unsaved changes.
- **Every edit is one Undo step**, so a wrong result can be taken back with <kbd>Ctrl</kbd>+<kbd>Z</kbd> or by asking Claude to undo.
- **Work on copies of your projects**, and save a copy before each session with Claude. `save_model` without a path saves over the current file.
- **Model data is sent to Claude.** When you ask a question, Claude reads model information (object names, quantities, screenshots...) and sends it to Anthropic's Claude service for processing. Follow your organization's and your clients' rules for confidential projects.

## Troubleshooting

| Message (verbatim excerpt) | Cause | What to do |
|---|---|---|
| `Cannot connect to SketchUp at 127.0.0.1:9876. Open SketchUp and check Extensions > SU MCP Bridge > Status ...` | SketchUp is not open, or the bridge is not installed or is stopped. | Open SketchUp and check *Status*. If the *SU MCP Bridge* menu is missing, repeat install step 2. If Status shows `STOPPED`, click *Start server*. |
| `SketchUp did not respond within 120s (command '...'). ... MAY HAVE ALREADY RUN` | A model-editing command took longer than the timeout. It may have finished. | Do not repeat it right away. Check the model, and if something was duplicated, undo it (after `save_model`, `open_model`, `new_model`, `export_*` or `undo` itself, check the file or model instead of using undo). Raise the timeout in *Configure* (other clients: `SKETCHUP_MCP_TIMEOUT`). |
| `SketchUp did not respond within 120s (command '...'). This command does not modify the model and can be retried` | A read command (for example a takeoff on a large model) is still running. | Raise the timeout first (*Configure*, or `SKETCHUP_MCP_TIMEOUT` in other clients), wait until SketchUp is no longer busy, then ask again. |
| `SketchUp refused the command ... access token` | The bridge is 1.7 or later and the server is older, or SketchUp runs under another user account. | Install the latest `.mcpb` (or update your server copy). If SketchUp really runs as another user, turn the check off: *Extensions > SU MCP Bridge > Require access token*. |
| `Unsupported command: ...`, or `ping` returns `warning: The bridge in SketchUp ... is v..., older than the bundled v1.10.0` | The bridge in SketchUp is older than the Claude extension. | Run `install_sketchup_bridge` again, then fully quit and reopen SketchUp. |
| `Port 9876 is used by another SketchUp window (or another program).` | Two SketchUp windows are open. Claude controls the first one. | Close the other window, then click *Extensions > SU MCP Bridge > Start server*. |
| `Windows does not allow port 9876 ...` | The port is in a range reserved by Windows/Hyper-V. | Use *Extensions > SU MCP Bridge > Change port...*, restart SketchUp, then set the same port in *Configure* (other clients: `SKETCHUP_MCP_PORT`). |
| `run_ruby must not call exit/abort (SystemExit) - changes were rolled back` | The Ruby snippet called `exit` or `abort`. | Nothing was changed. Ask Claude to rewrite the code without `exit`. |
| `Command '...' HAS RUN in SketchUp but its result could not be sent ...` | The command ran, but its result could not be encoded. | Do not run it again. Ask Claude to check with `model_info` or `selection_info`. |
| `No SketchUp version that has been opened at least once was found on this machine.` | `install_sketchup_bridge` found no SketchUp user folder. | Open SketchUp once, close it, then ask again, or install `su_mcp.rbz` manually. |
| Every SketchUp tool appears twice | Another SketchUp MCP server (for example an older `"sketchup"` entry) is still configured in `claude_desktop_config.json`. | Remove that entry (*Settings > Developer > Edit Config*) and restart Claude Desktop. |

The log file (*Extensions > SU MCP Bridge > Open log file*) records command names, times and error messages, but no geometry and no full code. Error messages can quote parts of `run_ruby` code and file or object names, so review the file before sharing it.

## Build from source

```bash
cd mcpb
npm install
npm run build     # bundle with esbuild, build su_mcp.rbz from ../extension, validate + pack dist/sketchup-mcp-<version>.mcpb
npm test          # smoke test + unit tests against a mock bridge (no SketchUp needed)
npm run release   # build + unit tests + ../release/SketchUpMCP_v<version>/ and its .zip (PDF guides need Microsoft Edge)
```

- The version must match in 4 places: `mcpb/package.json`, `mcpb/manifest.json`, `extension/su_mcp/main.rb` (`VERSION`) and `extension/su_mcp.rb` (`ext.version`). The build stops if they differ.
- The Ruby bridge keeps Ruby 2.2 syntax so it runs on SketchUp 2017 and later (no `&.`, `Array#sum`, `match?`...).
- Do not change `name` (`sketchup-mcp`) or `author.name` in `manifest.json`: Claude Desktop uses them as the install ID, so changing either one makes a new release install as a second extension instead of an update.
- `node scripts/smoke-test.mjs --live` calls the read-only tools against a running SketchUp. Use it only with a model you can safely work on.
- `node scripts/live-test.mjs` runs the editing tools in a new, empty, unsaved model (it refuses any other) and removes everything it made.

## Repository layout

```
extension/                   Ruby bridge (SU MCP Bridge)
  su_mcp.rb                  loader registered with SketchUp
  su_mcp/main.rb             TCP server on 127.0.0.1, commands, menu, status, log
mcpb/                        Node.js MCP server packaged as a Claude Desktop extension
  src/index.mjs              MCP tools, connection to the bridge, install_sketchup_bridge
  manifest.json              .mcpb manifest (tools, user settings: port, timeout)
  scripts/                   build.mjs, unit-test.mjs, live-test.mjs, smoke-test.mjs, release.mjs, versions.mjs, make-icon.mjs
  release-docs/en/           GUIDE.html, SAMPLE_PROMPTS.txt (English)
  release-docs/vi/           HUONG_DAN_SU_DUNG.html, CAU_LENH_MAU.txt (Vietnamese)
docs/images/                 README images (hero, demo GIF, social preview)
server.json                  entry for the official MCP Registry
.github/workflows/ci.yml     build + tests on Windows
.github/workflows/publish-mcp-registry.yml   publishes server.json to the MCP Registry (run by hand)
```

## Credits

Some ideas come from [zinin/sketchup-mcp2](https://github.com/zinin/sketchup-mcp2) (MIT): catching every exception in eval, the "may have already run" message, restoring the camera after a capture, and checking the minimum version. No code was copied. The third-party libraries bundled into the server are listed with their licenses in `THIRD_PARTY_NOTICES.txt`, which the build generates.

SketchUp is a trademark of Trimble Inc. Claude is a trademark of Anthropic. This project is not affiliated with or endorsed by either company.

## License

Released under the [MIT License](LICENSE). Copyright (c) 2026 Khuong Doan.
