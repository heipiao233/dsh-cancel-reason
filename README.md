# dsh-cancel-reason（取消理由）

你停掉一条正在运行的命令时，这个插件会问一句“为什么停”，然后把这个理由**写进被停掉的那件事自己的上下文**里——不是事后发一条用户消息。前台命令写进它的工具返回值，后台任务写进它的完成通知。

前台命令：

```
tick 1 17:02:06
tick 2 17:02:07
[stopped: cancelled by the user]
[killed by signal: SIGTERM]

[用户取消理由] 这条命令我已经跑过了，不要重复执行
```

后台任务（Agent 随后收到的那条 `tool-jobs` 完成通知里）：

```
background job bash-9 (bash: npm test -- --watch) finished [status: killed, signal: SIGTERM; cancelled by the user]. Read its output with job_output.

[用户取消理由] 这个任务不用继续了
```

## 为什么放在上下文里

- **Agent 天然被挂住**：问题没答完，前台的工具调用就还没返回、后台的这一步就还没开始，Agent 不会一边等你一边继续跑下一步。
- **上下文正确**：理由和它解释的那次调用/那条通知在一起，不会变成一条莫名其妙的用户消息。
- **不需要理由的取消就不问**：整轮暂停（停止按钮、Esc）没有可写的上下文，直接不问。

## 行为

命令被**人**停掉（任务卡片上的“停止任务”），job 控制器记录取消原因 `cancelled by the user`。插件按两种形态各拦一处：

**前台命令**——shell 工具把它写进规范返回值 `stopped` 字段（只认这一个字段，不看文本、不认工具名，bash / pwsh / 常驻 shell 都适用）：

1. 工具结果在提交前被 `tools/post-execute` 拦住；
2. 提问面板问一句：标题 `取消理由`、问题 `为什么停止这条命令？`、细节是被停的命令（**渲染成代码块**，见下），一个自动聚焦的输入框 + `跳过` / `提交`；
3. 你提交后，理由追加到工具结果末尾，然后结果才落库，Agent 继续。

**后台任务**——它的工具调用早已返回，所以停掉后 Agent 收到一条 `tool-jobs` 完成通知：

1. 插件在 `agent/pre-step` 拦住这一步，认出通知里的 `cancelled by the user` 和 `<bash|pwsh>: <命令>`；
2. 同一个提问面板再问一次（细节是通知里那条命令）；
3. 你提交后，通知里那条命令被改写成代码块、理由追加到末尾，随后通知按改写后的内容落库并进入模型上下文——重启/回放也还在。

通用：

- **命令一律用代码块渲染**：提问的细节和后台通知里的命令都包进 Markdown 围栏（围栏语言用工具名 / job kind）。原因是命令里的 `$(…)`、`$i`、`$env:TEMP` 这类 `$` 会被 Markdown 当成数学公式定界符，渲染成 LaTeX 一样的怪东西；围栏长度会按命令里最长的连续反引号自动加长，不会被命令自身的 ``` 提前闭合。
- 你点 `跳过`、卡片被关掉、或者这个会话没有可提问的界面——上下文原样提交，什么也不加。
- 等待期间你按停止按钮中断整轮，等待立即结束，上下文原样提交。
- 后台任务只在 `bash` / `pwsh` 这类命令任务上问；被人停掉的子 Agent 任务（`subagent`）不是命令，不问。

不会问的情况：命令超时、模型自己调 `job_kill`、父 Agent 取消、hook 取消、子 Agent 会话里的调用、整轮取消、子 Agent 任务被停。

## 安装

在 DSH 的插件管理器里把这个仓库作为 bundle 安装：

```
github:heipiao233/dsh-cancel-reason
```

或者自己接线（等价于插件管理器做的事），把它加进 profile 的 `dsh.profile.bundles`，它自带的 `cordis.patch.yml` 会插入这一行：

```yaml
- insert:
    - id: cancel-reason
      name: dsh-cancel-reason
```

两种方式都需要 **重启一次 dsh**（Host 插件不参与源码热更，profile 的 `hmr` 是 `root: []`）。会话日志是持久的，重启后照常接着用。

## 可调项

本目录是 `link:` 进 profile 的，直接改文件即可（`@deepseek-ai/schemastery` 在插件目录里解析不到，所以这里用常量而不是 Config 表单）：

| 位置 | 含义 |
| --- | --- |
| `index.js` `HEADER` / `QUESTION` | 提问的标题与问题文案（默认中文） |
| `index.js` `MAX_COMMAND` / `MAX_REASON` | 命令块与理由的截断长度 |
| `index.js` `USER_KILL_REASON` | 识别人工停止用的原因字符串 |
| `index.js` `SHELL_JOB_KINDS` | 后台任务里算“命令”的 job kind（默认 `bash` / `pwsh`） |
| `cordis.patch.yml` | 插件行本身（id / name） |

## 结构

| 文件 | 作用 |
| --- | --- |
| `index.js` | 全部逻辑：`tools/post-execute`（前台结果）+ `agent/pre-step`（后台通知）+ 提问 + 改写 |
| `cordis.patch.yml` | 插入一行 Loader 入口 |
| `locale/{zh,en}.json` + `icon.svg` | 插件管理器卡片文案与图标 |
| `test/logic.mjs` | 无 Harness 的自测：桩掉 Cordis 上下文与提问服务，驱动 `post-execute` 与 `pre-step` 瀑布（15 项）。`node test/logic.mjs` |

## 已知边界

- 被提升为后台的前台命令（超时转后台那种）走通知路径，不再有工具返回值可写。
- `run_code` 里的嵌套调用不问：那是复合工具自己的程序在等，不是模型在等。
- 提问用 Harness 自带的 user-questions 面板；profile 里没有这个能力（例如纯 headless 组合）时插件不激活，命令被停也不会追问。
- 如果等待期间你中断了整轮，浏览器里的提问卡片可能需要你再点一次关闭——Host 侧没有撤销客户端卡片的接口。

## License

[MIT](LICENSE)
