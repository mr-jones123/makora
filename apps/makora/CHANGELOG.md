# makora changelog

Generated from conventional commits by `scripts/release-plan.mjs --write` in each release commit; do not edit by hand.

## [0.9.20](https://github.com/mr-jones123/makora/releases/tag/makora-v0.9.20) - 2026-12-23

### Fixes

- **makora:** create the models store's folder and write the file private ([102ab68](https://github.com/mr-jones123/makora/commit/102ab68db03796a17409dbdf7d0452c82a2b9801))
- **makora:** drop the aside feed and conversation when opening the pane fails ([af391f5](https://github.com/mr-jones123/makora/commit/af391f55f329e034da6f3dc9712ae766548bdd31))

## [0.9.19](https://github.com/mr-jones123/makora/releases/tag/makora-v0.9.19) - 2026-12-23

### Fixes

- **makora:** leave a recorded kernel alone while the makora that owns it still runs ([3d374d4](https://github.com/mr-jones123/makora/commit/3d374d40c9460bcc897592291fc17388bfc0c51a))
- **makora:** wrap and cache only the thinking rows a collapsed transcript shows ([8be5a46](https://github.com/mr-jones123/makora/commit/8be5a46442987c77b2b7b9b2233f457124a03472))

## [0.9.18](https://github.com/mr-jones123/makora/releases/tag/makora-v0.9.18) - 2026-12-23

### Fixes

- **makora:** draw a mermaid diagram wider than the screen clipped, with its columns noted ([64d4d19](https://github.com/mr-jones123/makora/commit/64d4d19ba7df70841f8738b531c57d5949d6a19b))
- **makora:** wrap a long input in the dialogs onto new lines instead of clipping it ([500677d](https://github.com/mr-jones123/makora/commit/500677dda4e5112c760fb499e7df5c75388ac69a))

## [0.9.17](https://github.com/mr-jones123/makora/releases/tag/makora-v0.9.17) - 2026-12-22

### Features

- **makora:** an approved plan names the todo list with the plan's title ([81b1865](https://github.com/mr-jones123/makora/commit/81b1865bcade07066f0d4cb175558b131ac8d344))

### Fixes

- **makora:** todos.list() accepts await like the other todo helpers ([0c50593](https://github.com/mr-jones123/makora/commit/0c505933eb6bf2f3eb1c4b864bbe892cf1c41c55))

## [0.9.16](https://github.com/mr-jones123/makora/releases/tag/makora-v0.9.16) - 2026-12-22

### Features

- **makora:** open the todo panel by itself when a list appears and keep its dock item visible ([fd9d110](https://github.com/mr-jones123/makora/commit/fd9d1108f88af3095e1a6a5df3ff785ed1743d8e))

## [0.9.15](https://github.com/mr-jones123/makora/releases/tag/makora-v0.9.15) - 2026-12-22

### Features

- **makora:** plan mode fans research out to review subagents and bash jobs ([d0b1977](https://github.com/mr-jones123/makora/commit/d0b19772fc320252277b5c8aa1ac8ce621a9b863))

## [0.9.14](https://github.com/mr-jones123/makora/releases/tag/makora-v0.9.14) - 2026-12-22

### Fixes

- **makora:** render the plan review with the transcript's markdown renderer ([edbb471](https://github.com/mr-jones123/makora/commit/edbb4714fe725ddf6db10bf3d78775fce042f7d4))

## [0.9.13](https://github.com/mr-jones123/makora/releases/tag/makora-v0.9.13) - 2026-12-22

### Fixes

- **makora:** make the detached-cell tests independent of machine speed ([7ed1676](https://github.com/mr-jones123/makora/commit/7ed1676b1224d358109b0a99e768ccc177f8053b))
- **makora:** let node pick test workers from the machine's cores ([f677341](https://github.com/mr-jones123/makora/commit/f6773417cf6ceda370c9c90d59c7c28efb5a926c))

## [0.9.12](https://github.com/mr-jones123/makora/releases/tag/makora-v0.9.12) - 2026-12-22

### Features

- **makora:** show the /btw aside as a floating pane over the main screen ([8231a7d](https://github.com/mr-jones123/makora/commit/8231a7da803e47201f72b1ddb3b89e9210aa4c6b))

## [0.9.11](https://github.com/mr-jones123/makora/releases/tag/makora-v0.9.11) - 2026-12-22

### Features

- **makora:** todo list intent title and who is working on each item ([87959c9](https://github.com/mr-jones123/makora/commit/87959c99f4419077d67ed55a4649fd4a729e1fa8))

## [0.9.10](https://github.com/mr-jones123/makora/releases/tag/makora-v0.9.10) - 2026-12-22

### Features

- **makora:** refresh model catalogs with makora update --models ([57a28d4](https://github.com/mr-jones123/makora/commit/57a28d4fd5835953cb2ea029a29b972ed6829926))

## [0.9.9](https://github.com/mr-jones123/makora/releases/tag/makora-v0.9.9) - 2026-12-17

### Features

- **makora:** plan ready tag in the top bar while a plan waits for review ([09dc5ce](https://github.com/mr-jones123/makora/commit/09dc5cea73258d1998c46cac4fda8b6cc7b08125))
- **makora:** plan mode prompt and plan skill hand the plan over with plan_ready; slices carry a Done when line ([60b3443](https://github.com/mr-jones123/makora/commit/60b344315a48278c7c1c6c8b2570fc8f206e2b0b))
- **makora:** approve or keep planning in the review screen, recorded in the commit that admits the message; approval seeds todos from the plan slices ([723a9d7](https://github.com/mr-jones123/makora/commit/723a9d7009a293a4efba2b1937cf65fd5182f375))
- **makora:** plan review screen opens on a pending plan_ready, scrolls the plan, closes with esc ([9ed9f0a](https://github.com/mr-jones123/makora/commit/9ed9f0a66b799f7d8e1247fe151f27e661d40443))
- **makora:** plan_ready(path) hands a plan file under the plans folder to the user for review ([19616cb](https://github.com/mr-jones123/makora/commit/19616cb3405578d2163570886f078e234a1c6672))
- **makora:** spawn(todos=...) seeds a child's todo list; its record, result and dashboard row show done/total ([4d23726](https://github.com/mr-jones123/makora/commit/4d237263ba6472b031c6de67cd5c36495bd41367))
- **makora:** name the todos helpers in the prompt and map pstack todolists to todos.set ([e591b1b](https://github.com/mr-jones123/makora/commit/e591b1bc9f1f52fae85c2cdc2318142a843ca018))
- **makora:** todo panel on ctrl+t and a todos item in the dock ([cf99dd6](https://github.com/mr-jones123/makora/commit/cf99dd6538666fda73b9a93b9c1446c964c579ca))
- **makora:** a per-conversation todo list with done_when and evidence, behind the todos helper ([a119e9b](https://github.com/mr-jones123/makora/commit/a119e9b13b354708f4620a240e4ab8913e5b9af7))
- **makora:** in plan mode open every run with the plan skill ([8475c84](https://github.com/mr-jones123/makora/commit/8475c84bba50a2498b794e5253a5ce85e4fb9a15))
- **makora:** run Loki in every git repository, with built-in rules when there is no policy ([8c8e1b1](https://github.com/mr-jones123/makora/commit/8c8e1b12e115b671b9ae98f6bcf25fdad7a77a0c))
- **makora:** show plan mode in the top bar and the editor border ([52b83dd](https://github.com/mr-jones123/makora/commit/52b83dd42c729211f114ccf5d4301c5beca2e134))
- **makora:** draw mermaid blocks in the transcript as box art ([a2c0cfb](https://github.com/mr-jones123/makora/commit/a2c0cfb717bac39f4e4e6d839f073fa746066808))
- **makora:** port the mermaid markdown transformer into tui/mermaid.ts ([63c03d2](https://github.com/mr-jones123/makora/commit/63c03d2034f2432d2f4eed384d2f8d6e6c3e7f78))
- **makora:** /keybindings opens a panel listing every key binding ([0a6445f](https://github.com/mr-jones123/makora/commit/0a6445f8acc3a7fe02c54b8d568edffc9840baa7))
- **makora:** drop the main screen hint row; the exit warning shows on the status row ([62b785b](https://github.com/mr-jones123/makora/commit/62b785b869db75a0a500230304b7d4d54c79ab77))
- **makora:** drop the elapsed clock from the top bar ([acca626](https://github.com/mr-jones123/makora/commit/acca626481a5f22effdd572dadbfbce5106df3a2))

### Fixes

- **makora:** integration of mermaid with the plan stack: import order, formatting, streaming on the assistant test row ([9be9933](https://github.com/mr-jones123/makora/commit/9be9933f7393f9fc0daae0f824d4a8dc134ba8d9))
- **makora:** Loki leaves no ruff cache in a repository without a policy ([b72539d](https://github.com/mr-jones123/makora/commit/b72539d695266826dfa8527a1b949e6208e45e50))

## [0.9.8](https://github.com/mr-jones123/makora/releases/tag/makora-v0.9.8) - 2026-12-14

### Features

- **makora:** clickable links in user messages and child reports ([516deb3](https://github.com/mr-jones123/makora/commit/516deb37edfdcf32d08687c7fa6235abf9b782e6))
- **makora:** clickable links in the plan pane ([fe48ac7](https://github.com/mr-jones123/makora/commit/fe48ac7f42e8d339f2207652bd3e3543809767b6))
- **makora:** the plan pane's rows, mermaid rendering and state ([9afa65a](https://github.com/mr-jones123/makora/commit/9afa65a63e6246770551730f49f96973b7834bc2))
- **makora:** a technical-docs playbook, with an Obsidian and Pele section ([b34991c](https://github.com/mr-jones123/makora/commit/b34991c1a8d5187dcfea51fa194c040562da0ec3))
- **makora:** a plan skill, routed before the first edit ([9aeca2c](https://github.com/mr-jones123/makora/commit/9aeca2c2b2d141737963eaaba7281bc918a88c80))
- **makora:** plan mode keeps code still while the plan is written ([7c311c6](https://github.com/mr-jones123/makora/commit/7c311c632a1a92ae4d42ad24c919eb341732b91e))

### Fixes

- **makora:** a running cell's row waits at the bottom of the transcript ([89d772e](https://github.com/mr-jones123/makora/commit/89d772ed8f0dd8285f0b6427cb56649ce6e8032d))
- **makora:** review and notes requests open their skills, not technical-docs ([53173e1](https://github.com/mr-jones123/makora/commit/53173e1272868805a8179e3f446cf8106bf0184c))
- **makora:** return an empty wait_agents at once when nothing is running ([58cf7d9](https://github.com/mr-jones123/makora/commit/58cf7d9ead78d01e5a8dc85d923197f1b219bb6f))

## [0.9.7](https://github.com/mr-jones123/makora/releases/tag/makora-v0.9.7) - 2026-12-11

### Fixes

- **makora:** give a project-notes diagram its own background ([26070ed](https://github.com/mr-jones123/makora/commit/26070ed06e9295bec3ea7a5b979bdd057d290c5d))
- **makora:** place every waiting steer at one tool boundary, and say when a sent prompt is read ([cbaa2fd](https://github.com/mr-jones123/makora/commit/cbaa2fd0abc488065de78a1a29cf6a5e02411584))

## [0.9.6](https://github.com/mr-jones123/makora/releases/tag/makora-v0.9.6) - 2026-12-10

### Features

- **makora:** bundle project-notes, which writes docs/ and an Obsidian note with a Pele diagram ([8738038](https://github.com/mr-jones123/makora/commit/873803844620e0e4b194d6625be99f3474ce1fde))

## [0.9.5](https://github.com/mr-jones123/makora/releases/tag/makora-v0.9.5) - 2026-12-10

### Features

- **makora:** attach the image when a paste is an image file's path ([0d0dec4](https://github.com/mr-jones123/makora/commit/0d0dec4712636bf8d0b4134faa60028ea15fa6d1))
- **makora:** route formal verification, hillclimb, session pickup, pause and autonomous runs ([5ea7435](https://github.com/mr-jones123/makora/commit/5ea743554e3feba7ee6df0dc97208a785b7df17f))

### Fixes

- **makora:** do not report a subagent round the user woke to its parent ([8359e2f](https://github.com/mr-jones123/makora/commit/8359e2f01baf864cadb9e1bc83dd568bfb8e31f5))
- **makora:** tell the model it can look at images with show() ([9506dd6](https://github.com/mr-jones123/makora/commit/9506dd626b4592d5830a29c0f4dd89b1e9ed7fcf))

## [0.9.4](https://github.com/mr-jones123/makora/releases/tag/makora-v0.9.4) - 2026-12-08

### Fixes

- **makora:** deliver a detached cell's or job's end as a steer, and keep it after Esc ([07633e8](https://github.com/mr-jones123/makora/commit/07633e8e63812b7deb8bde3abfe6a67de7d6878a))

## [0.9.3](https://github.com/mr-jones123/makora/releases/tag/makora-v0.9.3) - 2026-12-08

### Fixes

- **makora:** keep an aside note's text as written in its notice ([e938d58](https://github.com/mr-jones123/makora/commit/e938d585523161aff07e1ebe48f0797bda7f15d7))
- **makora:** give each job its own color and show a queued job result as its row ([884ff9c](https://github.com/mr-jones123/makora/commit/884ff9c92c92b5f07b3f68d85f1958fe62ea2bfd))

## [0.9.2](https://github.com/mr-jones123/makora/releases/tag/makora-v0.9.2) - 2026-12-07

### Features

- **makora:** run cells in a side kernel while one is detached, and merge it back ([aa2a0e7](https://github.com/mr-jones123/makora/commit/aa2a0e773a0ec357c45036cb4b4e5ae79626c704))
- **makora:** show detached cells in the jobs panel and their end as a cell row ([62fafea](https://github.com/mr-jones123/makora/commit/62fafeab3e1e97d8161e2c3743782f7eb82ed895))
- **makora:** detach a python cell still running after detach_after seconds ([af07f3f](https://github.com/mr-jones123/makora/commit/af07f3f49ebf60dcdd0e8a9f82109fa6e91297cd))
- **makora:** keep detached python cells on a session-owned CellHost ([ae3f23f](https://github.com/mr-jones123/makora/commit/ae3f23f54364f1e51b5449a6f8308993bbba81d6))
- **makora:** add an aside thread, /send, hidden empty sessions and the window title ([741c6a2](https://github.com/mr-jones123/makora/commit/741c6a282e84321bb32971fcc40c5b7439c1e704))

### Fixes

- **makora:** group only snapshot variables that share a mutable object ([1f3d9b7](https://github.com/mr-jones123/makora/commit/1f3d9b7bb90ff935f45b374ca6a3a04b3ac221ce))
- **makora:** pass Loki the real cwd for symlinked checkouts ([34cd538](https://github.com/mr-jones123/makora/commit/34cd538151bba3905fd6f474ff58182453275d41))

## [0.9.1](https://github.com/mr-jones123/makora/releases/tag/makora-v0.9.1) - 2026-12-07

### Fixes

- **makora:** give the user's messages their own background ([149923d](https://github.com/mr-jones123/makora/commit/149923d5912c9cddf8c40162ad5893304c34d1a2))
- **makora:** show a failed or lost job's reason and full-output path in its expanded row ([ab1efc7](https://github.com/mr-jones123/makora/commit/ab1efc7302d41173c45cd347e7903cecfda9b202))
- **makora:** keep run.ts under its line cap by moving job and dock data to their owners ([8c77117](https://github.com/mr-jones123/makora/commit/8c771176f8b7fb1afc78833c8153ce02d3230f7f))
- **makora:** type told jobs as ended and format the TUI changes ([ae2f16d](https://github.com/mr-jones123/makora/commit/ae2f16d61f2848a1ef4fa910888c6b14688a129a))
- **makora:** show running jobs, collapse job rows, color cells, Enter steers ([65be0fd](https://github.com/mr-jones123/makora/commit/65be0fdedf231dc7cb25db560cc7999c51eb32ff))
- **makora:** end cell and wait_agents waits when the user sends a message ([e263a8d](https://github.com/mr-jones123/makora/commit/e263a8de7422ef8c533a39374c53a063193b3374))

## [0.9.0](https://github.com/mr-jones123/makora/releases/tag/makora-v0.9.0) - 2026-12-04

### Features

- **makora:** hide skills from the slash menu and show the version in the top bar ([95d53d7](https://github.com/mr-jones123/makora/commit/95d53d7e448566e0f10dd114ef04122e4928e95c))
- **makora:** route messages to playbooks and index makora's own skills ([ab7efda](https://github.com/mr-jones123/makora/commit/ab7efda9f9eaa27ecd3684571de2b859055293a3))

## [0.8.0](https://github.com/mr-jones123/makora/releases/tag/makora-v0.8.0) - 2026-12-04

### Features

- **makora:** rank the brief by use and leave unused claims out ([2cc5755](https://github.com/mr-jones123/makora/commit/2cc57552b87215beda961e486c2cdbf5f14fbdad))
- **makora:** name the claims about a file a cell writes ([e18f18f](https://github.com/mr-jones123/makora/commit/e18f18fcb9c9e68f7bd47e209fbaed165544152a))
- **makora:** escalate unsure dreamer labels and bench the dreamer ([a81632d](https://github.com/mr-jones123/makora/commit/a81632dd4b19dfdeeca2346c60038ea675911882))
- **makora:** sweep sessions into memory when one closes, once a day ([f573762](https://github.com/mr-jones123/makora/commit/f5737628b3c19eefd3da57c8bd4e0144b318698d))
- **makora:** recall the claims that bear on each message ([3ab2c86](https://github.com/mr-jones123/makora/commit/3ab2c86c11fcf503d141320dbda4cdaac6fec10c))
- **makora:** start each session with a memory brief ([c32218c](https://github.com/mr-jones123/makora/commit/c32218c64eb727024f52a1a7ee80db690e0f014d))
- **makora:** apply every dreamer label in a consolidation ([0d3ae3a](https://github.com/mr-jones123/makora/commit/0d3ae3a467275d7dd8386f2b26b2c302a346ad53))
- **makora:** keep secrets out of memory ([96b7665](https://github.com/mr-jones123/makora/commit/96b7665de467b56a0f49a04a114019a95d5159fa))

### Fixes

- **makora:** harden memory's bench, pointers, brief and odds parsing ([8db3c4a](https://github.com/mr-jones123/makora/commit/8db3c4a2aa2d8b86fd312bdc09307bb43de07f99))

## [0.7.0](https://github.com/mr-jones123/makora/releases/tag/makora-v0.7.0) - 2026-12-04

### Features

- **makora:** TLA+ and STITCH++ steps in the bug-fix and feature playbooks ([594ab41](https://github.com/mr-jones123/makora/commit/594ab41fcec217c10628cb0fc7bbba1af7618601))
- **makora:** report a stored session with makora usage ([39eb6c2](https://github.com/mr-jones123/makora/commit/39eb6c211865342c6d5d42a996ee6da7fcf1f295))
- **makora:** checked subagent verdicts, host checks and retries ([7796631](https://github.com/mr-jones123/makora/commit/7796631f23240549915f69b342294d8744e876c0))
- **makora:** Loki checks, secret masking and background jobs in the REPL ([802ef83](https://github.com/mr-jones123/makora/commit/802ef83cd3660efd1f748e9a834092cb0f389ad2))

### Fixes

- **makora:** clean up the bash-row script's temp folder ([6e7f334](https://github.com/mr-jones123/makora/commit/6e7f33478832042e48c4216156c7b03cc4a8777e))
- **makora:** stop the background jobs of a stopped or removed child ([0461992](https://github.com/mr-jones123/makora/commit/0461992682f1381248e03b1cbc1d79e1a578fb40))

## [0.6.0](https://github.com/mr-jones123/makora/releases/tag/makora-v0.6.0) - 2026-12-01

### Features

- **makora:** dream setup, automatic dreams, code anchors and merged claims in the wiki ([3490138](https://github.com/mr-jones123/makora/commit/3490138a3d5af0825fa5a85657c5c497ce8f0271))
- **makora:** consolidate saved claims with a choosable dreamer model ([4a534f6](https://github.com/mr-jones123/makora/commit/4a534f6adb4071831aa607405316c9057cb2dc48))
- **makora:** save memory claims from cells with memory.save ([4531a38](https://github.com/mr-jones123/makora/commit/4531a38d574899240c294dbbcbd91c16ab8d9c75))

### Fixes

- **ai,coding-agent:** replace models retired from the upstream catalog in tests ([cc2ed4b](https://github.com/mr-jones123/makora/commit/cc2ed4b4a95b71316889cc844cf17efe72c26937))
- **makora:** keep a regrouped claim's vector during a consolidation ([339eb24](https://github.com/mr-jones123/makora/commit/339eb24d1743cb8a916183d10b221800801e7aef))
- **makora:** keep a claim's own wording as its wiki headline ([cc609a1](https://github.com/mr-jones123/makora/commit/cc609a1202afef954166fdea514d7d6421c8a9db))
- **makora:** keep a regrouped claim among later candidates in a consolidation ([cc05650](https://github.com/mr-jones123/makora/commit/cc05650ba21dfdd679d3b8f7705ca2527c4b0dfa))
- **makora:** key memory episodes by session and version the memory schema ([012f405](https://github.com/mr-jones123/makora/commit/012f405571473558632b173b9f61c4b544a18b00))

## [0.5.2](https://github.com/mr-jones123/makora/releases/tag/makora-v0.5.2) - 2026-11-29

### Fixes

- **ai:** expect low reasoning effort for DeepSeek V4 0731/0813 on Qwen Token Plan ([25e286c](https://github.com/mr-jones123/makora/commit/25e286c09f767affdaf82f30f45650488e94be7e))
- **makora:** delete a subagent's worktree folder when its run settles ([884ee45](https://github.com/mr-jones123/makora/commit/884ee4571a395da196e83cbdea872e8526717ee8))
- **ai:** drop GLM-5.2-Fast from Baseten test, retired upstream ([2f87c50](https://github.com/mr-jones123/makora/commit/2f87c504a104751fe253395e4c0a5a93b0c9331c))

## [0.5.1](https://github.com/mr-jones123/makora/releases/tag/makora-v0.5.1) - 2026-11-27

### Fixes

- **makora:** subagents run without a turn budget ([3b23b5e](https://github.com/mr-jones123/makora/commit/3b23b5efbe0834b7b38c91ef5bdf0ad59e757b74))

## [0.5.0](https://github.com/mr-jones123/makora/releases/tag/makora-v0.5.0) - 2026-11-27

### Features

- **makora:** pstack roles and panel seats can run on any model ([0e1cf42](https://github.com/mr-jones123/makora/commit/0e1cf422d4ae1be99fb1e4bad7c21d406835a389))
- **makora:** /review, a code review the main model fans out to review subagents ([a1bf210](https://github.com/mr-jones123/makora/commit/a1bf210d09754aa228fbcc416805283d5fc433fa))

### Fixes

- **coding-agent:** move tests and defaults off models the upstream catalog dropped ([cdcd44a](https://github.com/mr-jones123/makora/commit/cdcd44a1c1eb4d7a07e6fbaa3a3f546bee9ad92d))

## [0.4.0](https://github.com/mr-jones123/makora/releases/tag/makora-v0.4.0) - 2026-11-21

### Features

- **makora:** show queued prompts and steer the running turn with Alt+Enter ([36d0e7d](https://github.com/mr-jones123/makora/commit/36d0e7dabdb95e1e99a2d5b7f4284110b3cc5fdf))

## [0.3.0](https://github.com/mr-jones123/makora/releases/tag/makora-v0.3.0) - 2026-11-18

### Features

- makora memory: /dream, memory.search, and the Obsidian wiki ([b0cb6f9](https://github.com/mr-jones123/makora/commit/b0cb6f96c7d7864a03a0adbc6088f23327863caa))

### Fixes

- makora status row keeps the context gauge, and Ctrl+O toggles once ([6ee301a](https://github.com/mr-jones123/makora/commit/6ee301a5d8bb90b23d0698f3d3a8cc684cedb7aa))

## [0.2.0](https://github.com/mr-jones123/makora/releases/tag/makora-v0.2.0) - 2026-11-17

### Features

- makora /diff full screen with f ([2553349](https://github.com/mr-jones123/makora/commit/2553349eabf4865921af57320f03b4e0510c2352))
- makora names a session with the model, not just its first line ([930732a](https://github.com/mr-jones123/makora/commit/930732acbd9a5c4cf71653d698b48a1d87038df5))
- makora /verify-rules, TLA+ rules checked across input values on one page ([c7e834f](https://github.com/mr-jones123/makora/commit/c7e834f1ed27b0f05dffe9e4682744b5b963bf14))

## [0.1.1](https://github.com/mr-jones123/makora/releases/tag/makora-v0.1.1) - 2026-11-17

### Fixes

- makora images: Ctrl+V paste, images sent with messages, and show() from cells ([fec0141](https://github.com/mr-jones123/makora/commit/fec014195d9538ae3f9929794fdd33f72fb22150))

## [0.1.0](https://github.com/mr-jones123/makora/releases/tag/makora-v0.1.0) - 2026-11-17

### Features

- makora releases with install.sh, makora update, and versioning from conventional commits ([46f9f64](https://github.com/mr-jones123/makora/commit/46f9f64f5d7b420678273c498e3bb46e0fb34996))
- makora /quiz lists commits newest first ([f7eec26](https://github.com/mr-jones123/makora/commit/f7eec2668eb562a44a77dc9ded4de6da94a52f68))
- makora /quiz jumps straight to notes ([7635858](https://github.com/mr-jones123/makora/commit/76358583ef69165589a8958ed9146dc484cfccba))
- makora /quiz inline notes on the diffs ([e4f814e](https://github.com/mr-jones123/makora/commit/e4f814e7f68374715ea519dd19aa1243ca171332))
- makora /quiz, a standalone HTML quiz on what a session built and decided ([76a24e6](https://github.com/mr-jones123/makora/commit/76a24e63ace1ffc767b3a5f5346499a367b17ac8))
- makora pstack model roles and the /pstack picker ([200eb9b](https://github.com/mr-jones123/makora/commit/200eb9be67751afb1280672660ac5c58f3195457))
- makora rm, worktree cleanup, per-repo git write queue, slots for woken subagents, dashboard scrolling ([21b1f80](https://github.com/mr-jones123/makora/commit/21b1f806d793f0903b6882e5ddea4f9dae9db097))
- makora subagents with worktrees, and the agents dashboard ([4eb09a1](https://github.com/mr-jones123/makora/commit/4eb09a12fb66d534cbc5839f1c69afe0290654fd))
- makora /fork with the fork point's variables and files ([f3901f3](https://github.com/mr-jones123/makora/commit/f3901f3b5c816593b5bb37d25586dc14d20e605e))
- makora Python REPL with per-cell snapshots, and a /diff view ([c8e8e7a](https://github.com/mr-jones123/makora/commit/c8e8e7a1bde849604baeaf2e7eb08fb3413c4d6e))
- add makora, a Durable-based harness app (phase 1) ([7ab3e56](https://github.com/mr-jones123/makora/commit/7ab3e56b37a5ae1a8cd8a5327a276de76ac2eec8))
- **ai:** keep Anthropic OAuth account and organization, PI_AI_CLAUDE_CODE_VERSION override ([5f5cc04](https://github.com/mr-jones123/makora/commit/5f5cc04289119297775e5447c8cc1f8be672a498))

### Fixes

- **ai:** Together Kimi K3 test expects the upstream 1M output limit ([60b7b61](https://github.com/mr-jones123/makora/commit/60b7b6152dd3e5c6bb474e2259649a3ba58186ac))
- makora subagents waiting on their own children give back their running slot ([4781d24](https://github.com/mr-jones123/makora/commit/4781d24260017669ac3ddb88cc8005c6f0f94bc3))
