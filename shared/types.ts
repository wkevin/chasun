/**
 * 前后端共享的数据模型。
 *
 * 设计要点：
 * - id（内部 nanoid）全局稳定；displayId 用户可见、可重写。
 * - aliases 记录历史 displayId，避免重编号断引用。
 * - rawHeader / rawLines 是 round-trip 的"格式保险"：
 *   序列化时优先 verbatim 输出，只在字段被改动时才重写对应行。
 */

import type { AuthInfo } from './auth.ts';

export type Level = 1 | 2 | 3;
export type Status = 'active' | 'paused' | 'adjusted';

/** 标题正文的包裹标记：老格式 `__`，新格式 `**`，空串表示不包裹 */
export type HeaderWrap = '' | '__' | '**';

/**
 * 行区间 `[start, end)`，相对于所属 TreeNode.rawLines。
 * 解析时记录，编辑时用于定位/增删对应行块。
 */
export type Span = [number, number];

export interface KRChild {
  /** 子项文本（不含列表标记与缩进） */
  text: string;
  /** 子项的列表标记（`-` / `*` / `1.`），缺省 `-` */
  bullet: string;
  /** 整行原始内容（含缩进与前缀），用于 round-trip */
  raw: string;
  /** 该子项的缩进量（相对 KR 主行），用于嵌套层级与渲染 */
  indent: string;
  /** 更深一层的子项（`- PHand` 下的 `- 位置重复度…` 等） */
  children?: KRChild[];
}

export interface KR {
  /** 内部稳定 id */
  id: string;
  /** 在所属 O 内的序号（1-based） */
  index: number;
  /** 去除 KR 编号与 owner 后的核心文本 */
  text: string;
  /** owner 标注（"张三" 或 "张三，王五"） */
  owner?: string;
  /** 多行子项（如 O2-3-2 KR2 的 4 个子项） */
  children: KRChild[];
  /** 主行原文 */
  raw: string;
  /** KR 块占据的源文件行（主行 + 子项行） */
  rawLines: string[];
  /** 在 node.rawLines 中的行区间 */
  span: Span;
  /** 主行缩进（源文件中 KR 一律顶格，保留字段以防缩进风格变化） */
  indent: string;
  /** 列表标记原样式：`-` / `*` / `1.` / `2)` */
  bullet: string;
  /** 旧格式的 KR 编号标记：`__KR1__` / `KR4` / `__KR1`；有序列表为空串 */
  prefix: string;
  /** 子项缩进基线（取该 KR 首个子项的缩进，缺省两空格） */
  childIndent: string;
  /** owner 前的分隔串（原样保留源文件里的空白，缺省 ` ——`） */
  ownerSep: string;
  /**
   * 行末的关联标记原文，含前后空白
   * （`' #ABC-1292 #ABC-1287'` / `' #1'` / 两者混着），无则空串。
   *
   * **整段尾巴原样存取**，这是 round-trip 字节一致的保证 —— 和 ownerSep 同一个思路。
   * 两种引用（用户故事 / Gitea issue）放在同一段里，先后顺序因此不会被动过。
   *
   * 展示时用 `parseLinks(linkRaw)` 取引用（`parseUsIds` / `parseIssueNumbers`
   * 是按种类过滤后的便捷函数），不要另存一份派生字段：
   * 同一个值存两处，迟早会对不上。
   */
  linkRaw: string;
}

export interface Description {
  /** 加粗前缀，如 "本周期聚焦" / "聚焦" / "场景定位"，可能为空 */
  label: string;
  /** 整段原始（含 label），用于 round-trip */
  raw: string;
  /** 占用的源文件行 */
  rawLines: string[];
  /** 在 node.rawLines 中的行区间 */
  span: Span;
}

export interface TreeNode {
  /** 内部稳定 id（o_<nanoid>） */
  id: string;
  /** 用户可见 id（O1 / O2-1-3），可被重编号 */
  displayId: string;
  /** 历史 displayId 列表（重编号后保留旧值） */
  aliases: string[];
  /** 父节点 id；顶层 O 为 null */
  parentId: string | null;
  level: Level;
  /** 去除 displayId 前缀与末尾状态标签后的纯标题 */
  title: string;
  status: Status | null;
  descriptions: Description[];
  krs: KR[];
  childIds: string[];
  /** 原始标题行（如 `# 让灵巧手成为工业与商业场景中不可或缺的生产力工具`） */
  rawHeader: string;
  /** 标题的 `#` 前缀（由 Tree.headerBase 决定，如 `#` / `##` / `###`） */
  headerHashes: string;
  /** 标题正文的包裹标记：`''` / `'__'` / `'**'` */
  headerWrap: HeaderWrap;
  /** 该节点"自身内容"占据的源文件行（不含子节点 header） */
  rawLines: string[];
  /** root 节点专属：尾部结构（`---` 与后续引导空行），非 root 始终为空 */
  rawTrailer: string[];
}

export interface Tree {
  /** 文档头部（第一个正文标题之前的全部内容，含引导 `---`） */
  preamble: string;
  /**
   * 层级基线：映射到 level 1 所需的 `#` 个数。
   *
   * 老格式正文从 `##` 起（base=2），新格式从 `#` 起（base=1）——
   * 解析时按正文第一个标题实测，新增节点时照此拼 `#` 前缀。
   */
  headerBase: number;
  /** 全文档主流的标题包裹标记，新增节点时沿用 */
  headerWrap: HeaderWrap;
  /** 顶层 O id 列表（按文件顺序） */
  rootIds: string[];
  /** 全部节点（id → TreeNode） */
  nodes: Record<string, TreeNode>;
  /**
   * 产品登记表（OKR.md 里的 `# Production` 段）。
   *
   * 产品**不是 OKR 的一条层级** —— 它是独立的一条坐标轴：
   * 树是软件视角，这一列是产品视角，两边靠 KR 行末的 `[P]` / `[P1.3]` 标记缝起来。
   * 文件里没有这一段时是空数组（不是 null：没有就是没有，别给"未加载"留位置）。
   */
  productions: Production[];
  /**
   * 通用维度登记表（`DIMENSIONS.md`；老部署是 OKR.md 顶部的 `# dimensions` 段）。
   *
   * 维度是正交坐标轴，不是 OKR 的一条层级。旧 `# Production` 段在内存里
   * 合成一个 `productions` 维度，保证旧文件和旧 UI 继续工作。
   */
  dimensions: Dimension[];
}

/**
 * 一款产品（`# Production` 段里的一个 `##`）。
 *
 * **不是 OKR 的一条层级** —— 它是一条独立的坐标轴：驱动/SDK/算法这些工作
 * 一份实现服务多款产品，按产品切 OKR 层级只能把它塞进其中一款、或者复制两份。
 */
export interface Production {
  /** 内部 id：`pr_0` / `pr_1` …（与 `tree.nodes` 的 `o_*` 不撞号） */
  id: string;
  /** 产品代码：KR 里 `[P]` 指的就是它（如 `P` / `L`） */
  code: string;
  /** 显示名（一般与代码相同） */
  name: string;
  /** 色块颜色（`#rrggbb`） */
  color: string;
  /** 颜色是文件里写的（true）还是色板按登记顺序分配的（false） */
  colorExplicit: boolean;
  /** 标题被 `~~` 划掉 = 已下线 → 画布上不显示 */
  deleted: boolean;
  /** 产品自己的段（产品目标 / 硬件参数 / 性能指标 / 算法要求 / 交付任务） */
  sections: ProductionSection[];
  /** 版本（`###`）：P1.3 / L1.0 等 */
  versions: ProductionVersion[];
}

/** 一个版本（`###`） */
export interface ProductionVersion {
  /** 内部 id：`pr_0_1` … */
  id: string;
  /** 版本代码：KR 里 `[P1.3]` 指的就是它 */
  code: string;
  /** 显示名（去掉 `~~` 之后的文字） */
  title: string;
  /** 色点颜色 —— 大产品色系里的那一档 */
  color: string;
  /** 标题被 `~~` 划掉 = 已下线 → 画布上不显示 */
  deleted: boolean;
  /** 这个版本的段 */
  sections: ProductionSection[];
}

/**
 * 一段：`产品目标` / `硬件参数` / `性能指标` / `算法要求` / `交付任务`。
 *
 * 段名是写死在文件里的（`- 产品目标` 这样的顶格 bullet），段里的条目是它的子 bullet。
 */
export interface ProductionSection {
  /** 段名（产品目标 / 硬件参数 / …） */
  label: string;
  /** 段里的条目 */
  items: ProductionItem[];
}

/** 段里的一条（可以是交付任务、参数、指标…） */
export interface ProductionItem {
  /** 正文（去掉负责人与行末的关联尾巴） */
  text: string;
  /** 负责人（"@张三 @王五"） */
  owner?: string;
  /** 行末的关联尾巴原样（' #ABC-33' / ' #3'） */
  linkRaw: string;
  /** 嵌套的子条目（如「触觉传感器」底下的分辨率 / 频率） */
  children: ProductionItem[];
}

/* ----------------- 通用维度（dimensions）----------------- */

/**
 * 一个维度（`DIMENSIONS.md` 里的一个 `# key`；OKR.md 内嵌段里是一个 `##`）。
 *
 * 例：`# productions` → key `productions`，条目 `## P`、`### P1.1`。
 * KR 行末用 `[productions:P:P1.1]` 引用。
 */
export interface Dimension {
  /** 引用 key：`[productions:P:P1.1]` 里的 `productions` */
  key: string;
  /** 显示名（`> 名称`，缺省 = key） */
  name: string;
  /** 展示顺序（`> 顺序`，缺省按文件顺序） */
  order: number;
  /** 层级标签（`> 层级: 产品 / 版本`） */
  levels: string[];
  /** 顶层条目（key 的下一级） */
  items: DimensionItem[];
  /** 来源：新 `# dimensions` 段，或旧 `# Production` 段兼容合成 */
  source: 'okr' | 'legacy';
}

/** 维度里的一个条目（`### P` / `#### P1.1` / 更深层）。 */
export interface DimensionItem {
  /** 内部 id：`d_<dimKey>_<n>` */
  id: string;
  /** 条目标题文字（`P` / `P1.1`），也是引用路径的一段 */
  code: string;
  /** 显示名（`> 名称`，缺省 = code） */
  name: string;
  /** 从维度根到本条的路径（`['P']` / `['P', 'P1.1']`） */
  path: string[];
  /** 路径的规范字符串（`P` / `P:P1.1`） */
  pathKey: string;
  /** 色点颜色 */
  color: string;
  /** 颜色是否显式写在 `> 颜色` 里 */
  colorExplicit: boolean;
  /** 标题被 `~~` 划掉 = 已下线 */
  deleted: boolean;
  /** 条目下的段（产品目标 / 硬件参数 …） */
  sections: DimensionSection[];
  /** 子条目（版本 / 子项） */
  children: DimensionItem[];
}

/** 维度条目下的一段（形状与产品段一致）。 */
export interface DimensionSection {
  /** 段名（顶格 bullet 的文字） */
  label: string;
  /** 段里的条目 */
  items: ProductionItem[];
}

/* ----------------- 用户故事（US）----------------- */

/**
 * CSV 里的一条用户故事（只投影展示用得到的列）。
 *
 * 这份数据**不进树**：CSV 每天都在变，而 OKR.md 很少变。把两者绑在一起
 * （树里带一份故事、构建时烤一份）等于让慢的那份被快的那份拖着走。
 * 现在是：树里只存 `#ABC-xxxx` 这样的标识，运行时去拉 CSV 查表。
 */
export interface UserStory {
  /** `标识`，如 `ABC-1292` */
  id: string;
  title: string;
  /** `状态`：已完成 / 开发中 / 新建 / 验证中 / 已开发 / 已阻塞 / 已废弃 */
  status: string;
  /** `指派给`，已剥掉尾部账号 */
  assignee?: string;
  /** `标签` 按分隔符切开 */
  tags: string[];
}

/* ----------------- API 请求/响应 schema ----------------- */

export type ApiResponse<T> =
  | { ok: true; data: T }
  | { ok: false; error: { code: string; message: string; details?: unknown } };

export interface PatchNodeBody {
  title?: string;
  status?: Status | null;
  /** 整段覆盖式替换；每项的 text 可含换行 */
  descriptions?: { label: string; text: string }[];
}

/**
 * 子项的**输入**形状（PATCH /api/kr 的请求体用）。
 *
 * 只有文本和层级：缩进是文件里的排版，由服务端按原文的缩进步长补齐 ——
 * 前端就算传了也没地方放（一条子项缩进多少，取决于它在第几层）。
 */
export interface ChildInput {
  text: string;
  children?: ChildInput[];
}

export interface PatchKRBody {
  text?: string;
  owner?: string | null;
  children?: ChildInput[];
}

export interface CreateNodeBody {
  parentId: string;
  level: 2 | 3;
  title: string;
  status?: Status | null;
}

export interface CreateKRBody {
  text: string;
  owner?: string;
}

export interface MoveNodeBody {
  newParentId: string;
  /** 省略或 'last' 表示追加到末尾 */
  position?: 'first' | 'last';
  /** 是否按新层级重写 displayId（旧值进 aliases），默认 false */
  renumber?: boolean;
}

export interface BackupMeta {
  file: string;
  size: number;
  mtime: string;
}

/** GET /api/capabilities 的返回：告诉前端这台服务器是否接受写操作 */
export interface Capabilities {
  /**
   * true = 服务器跑在只读模式（READONLY=1）。
   * 此时所有写接口返回 403，前端不显示任何编辑入口。
   */
  readOnly: boolean;
  /**
   * 前端能不能给编辑入口。**运行期**判定（当前 = 服务器没开只读）。
   *
   * 不再看构建期：独立分发后，别人 `npm run build` 出来的产物也要能编辑
   * OKR.md —— 「这份产物是不是开发版」不该决定装完能不能用。
   * 要按身份拦操作是下一阶段的事。
   */
  canEdit: boolean;
  /**
   * 这一屏有没有 OKR 可看（运行期判定）。
   *
   * false = 只显示任务表：来源是 `OKR_ENABLE=0`，或者数据根里根本没有 OKR.md。
   * 此时前端藏掉「OKR | Task」切换、画布和维度栏，直接落在任务表。
   * 老服务器不下发这个字段：按 true 处理（老行为）。
   */
  okrEnabled: boolean;
  /**
   * 任务详情的评论框要不要取「最新一条评论」做预览（`TASK_COMMENT_PREVIEW=0` 关）。
   *
   * false = 服务器完全不读 Gitea 的评论：接口直接 404，前端也不发那个请求，
   * 只保留「写评论」。老服务器不下发这个字段：按 true 处理（老行为）。
   */
  commentPreview: boolean;
  /**
   * Gitea 站点信息（网页根 / 仓库 / 组织），由后端在运行期给。
   * 没配 = null：前端把「点开 issue」这类链接降级成纯文本。
   */
  gitea: { web: string; repo: string; org: string } | null;
  /**
   * 用户故事系统站点信息（网页根 / 工作区）。没配 = null。
   */
  story: { web: string; workspace: string } | null;
  /**
   * 提单用的 issue 模板路径（`.gitea/ISSUE_TEMPLATE/…`）。
   *
   * 各仓库的模板文件名未必一样，所以由服务器在**运行期**下发，
   * 前端不用重新 build。某一类模板为 null = 没这个模板 → 那个入口不出现。
   */
  issueTemplates: { req: string | null; bug: string | null };
  /**
   * 这份数据是从哪个文件、什么时候读出来的。
   */
  source: SourceInfo | null;
  /**
   * 现在是谁登录的、他在 Gitea 里是什么身份。
   *
   * **只是「告诉前端」**：这一层不做任何授权判断 —— 能不能编辑只看
   * `canEdit`。要按身份拦操作是下一阶段的事。
   */
  auth: AuthInfo;
  /**
   * 这套部署自己的身份。
   *
   * `name` 是用户给自己这套系统起的名字（独立分发时来自用户项目
   * package.json 的 `name`，或环境变量 `APP_NAME`），顶栏品牌位显示它；
   * 没配就是默认名「逐日」。`engine` 是底下 chasun 引擎的版本，页脚版权行用。
   */
  app: { name: string; engine: string };
}

/**
 * 数据的出处：源文件的路径与修改时间。
 *
 * 带着时间是为了让页面能说清"你看到的这一版是什么时候的 OKR.md" ——
 * 文件可能被人从别处改过，页面得说得出"我这份是几点的"。
 */
export interface SourceInfo {
  /** 源文件路径 */
  sourcePath: string;
  /** 源文件的修改时间（ISO 8601） */
  sourceMtime: string;
}
