/**
 * 提单地址：模板路径来自服务器（运行期），缺模板就不给地址。
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { setRuntimeLinks } from '../config.ts';
import { newIssueUrl, issueTemplate, DEFAULT_ISSUE_TEMPLATES } from './newIssue.ts';

const gitea = { web: 'http://gitea.example.com', repo: 'acme/okr', org: 'acme' };

describe('issue 模板', () => {
  it('capabilities 还没回来：用默认值', () => {
    // 没调 setRuntimeLinks = 运行期配置还没到
    expect(issueTemplate('req')).toBe(DEFAULT_ISSUE_TEMPLATES.req);
    expect(issueTemplate('bug')).toBe(DEFAULT_ISSUE_TEMPLATES.bug);
  });

  it('服务器下发了别的文件名：用它', () => {
    setRuntimeLinks({
      gitea,
      story: null,
      issueTemplates: { req: '.gitea/ISSUE_TEMPLATE/feature.yml', bug: null },
    });
    expect(issueTemplate('req')).toBe('.gitea/ISSUE_TEMPLATE/feature.yml');
    // 服务器说是 null = 没有这个模板
    expect(issueTemplate('bug')).toBeNull();
    expect(newIssueUrl('bug')).toBeNull();
  });

  it('没有这个模板 → 不给地址（入口不出现）', () => {
    setRuntimeLinks({ gitea, story: null, issueTemplates: { req: null, bug: null } });
    expect(newIssueUrl('req')).toBeNull();
    expect(newIssueUrl('bug')).toBeNull();
  });

  it('没配 Gitea → 没有地址', () => {
    setRuntimeLinks({ gitea: null, story: null, issueTemplates: { req: null, bug: null } });
    expect(newIssueUrl('req')).toBeNull();
    expect(newIssueUrl('bug')).toBeNull();
  });

  it('地址是仓库的 issues/new + template 参数', () => {
    setRuntimeLinks({
      gitea,
      story: null,
      issueTemplates: { req: '.gitea/ISSUE_TEMPLATE/需求.yaml', bug: null },
    });
    expect(newIssueUrl('req')).toBe(
      'http://gitea.example.com/acme/okr/issues/new?template=' +
        encodeURIComponent('.gitea/ISSUE_TEMPLATE/需求.yaml')
    );
  });
});
