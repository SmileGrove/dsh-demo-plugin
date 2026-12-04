# dsh-cn-weather

查询**中国地区**天气的 dsh 插件。基于 [Open-Meteo](https://open-meteo.com)（免费、无需 API Key）。

## 提供的工具

| 工具 | 用途 |
| --- | --- |
| `weather_query` | 查询中国地区当前天气 + 未来 1-7 天预报。支持地区名（`region: "杭州"`）或经纬度（`latitude`/`longitude`）二选一 |
| `weather_search_region` | 按名称检索中国地区候选（省市、坐标、人口），用于重名歧义时让模型确认 |

地区名歧义（如「朝阳」「黄山」）时，`weather_query` 会报错并列出候选；模型可用
`weather_search_region` 查询候选后携带经纬度重试。人口显著占优的名称（如「杭州」）自动消歧。

## 安装到 profile

```bash
# 本地开发安装（link 模式，源码改动即时生效）
dsh plugin --profile <profile名> add /path/to/dsh-demo-plugin

# 校验 patch 是否已组合进 profile
dsh --profile <profile名> --dump-config
```

安装后本包作为 bundle 自动激活（`package.json` 的 `dsh.bundle.patch` 指向 `cordis.patch.yml`）。

## 配置

在 profile 的 `cordis.patch.yml` 中按行 id 覆盖（整行替换，需带上全部字段）：

```yaml
- patch:
    - id: cn-weather
      config:
        days: 3        # 默认预报天数 1-7
        timeout: 10000 # 单次 HTTP 请求超时（毫秒）
```

也可以在 web 端的插件管理页编辑（插件声明了 schemastery `Config`）。

## 本地测试

```bash
pnpm install
pnpm build   # 编译 src/ → dist/（main 指向 dist/index.js，发布产物）
pnpm test    # 冒烟测试：测的是 dist 产物，真实调用 Open-Meteo，校验 schema 与错误路径
```

端到端（需要 DeepSeek API Key）：

```bash
export DEEPSEEK_API_KEY=sk-xxx
dsh --profile weather-test "查一下杭州天气，简单总结"
```

## 打包与发布

```bash
pnpm pack    # 自动先跑 prepack（= pnpm build 编译 dist/），产出 dsh-cn-weather-<版本>.tgz
pnpm clean   # 清理 dist/
```

- `prepack` 钩子 = 编译 `dist/`：编译失败时打包直接失败（发布关卡）；tarball 含 `dist/`、`src/`、`cordis.patch.yml`、`README.md`
- 发布到 npm（需要先 `npm login`）：

  ```bash
  npm publish        # 同样会先跑 prepack 检查
  ```

  发布后，任何 dsh 里都能用包名安装：`dsh plugin --profile <名> add dsh-cn-weather`

- 发布到 GitHub：推送到仓库后，用仓库地址安装：`dsh plugin --profile <名> add github:<用户名>/dsh-cn-weather`
- 改动发布新版本：更新 `package.json` 的 `version`，再 `pnpm pack` / `npm publish`

## 实现说明

- 插件入口 `src/index.ts`：`inject: ['tools']`，在 `apply()` 中通过 `ctx.tools.register()` 注册两个工具
- 每个工具声明强制 JSON Schema 子集的 `output.schema`（对象节点用 `required: [...]` 数组），
  `render` 输出中文可读文本给模型，`presentationMeta` + `presentResult` 给 UI 一行摘要卡片
- HTTP 请求通过 `AbortSignal.any([exec.signal, AbortSignal.timeout(...)])` 转发取消信号并限制超时；
  `timeoutMs` 声明为协作式超时预算；只读查询声明 `isConcurrencySafe: () => true`
- Node ≥ 22.19（dsh 要求），TS 源码由 dsh 加载器直接装载（类型剥离）
