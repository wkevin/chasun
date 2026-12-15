/**
 * 页脚：一行小字的版权 / 归属说明。
 *
 * 独立分发后这套系统叫什么是用户定的（package.json 的 name / APP_NAME），
 * 但底下的引擎始终是 chasun —— 页脚把两件事都说清楚：
 *   - 自定义名字：`© 2026 my-okr · 由 逐日（chasun）v0.1.2 驱动`
 *   - 默认名字（开发场景）：不重复两遍，`© 2026 逐日（chasun）v0.1.2`
 * 名字和版本都来自 capabilities（见 treeStore 的 appName / engineVersion）。
 */
import { useTreeStore } from '../store/treeStore.ts';

export function AppFooter() {
  const appName = useTreeStore((s) => s.appName);
  const engineVersion = useTreeStore((s) => s.engineVersion);
  const year = new Date().getFullYear();
  const version = engineVersion ? ` v${engineVersion}` : '';

  const line =
    appName === '逐日'
      ? `© ${year} 逐日（chasun）${version}`
      : `© ${year} ${appName} · 由 逐日（chasun）${version} 驱动`;

  return (
    <footer className="app-footer">
      <span>{line}</span>
    </footer>
  );
}
