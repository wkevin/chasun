import { describe, it, expect } from 'vitest';
import { mentionQueryAt, commentTextLength } from './mentionInput.ts';

describe('mentionQueryAt', () => {
  it('刚敲完 @：query 为空，start 指向 @', () => {
    expect(mentionQueryAt('@', 1)).toEqual({ start: 0, query: '' });
    expect(mentionQueryAt('你好 @', 4)).toEqual({ start: 3, query: '' });
  });

  it('敲了一半的名字', () => {
    expect(mentionQueryAt('你好 @wan', 8)).toEqual({ start: 3, query: 'wan' });
    expect(mentionQueryAt('@liu', 4)).toEqual({ start: 0, query: 'liu' });
  });

  it('换行、中文标点后面也算', () => {
    expect(mentionQueryAt('第一行\n@zh', 8)).toEqual({ start: 4, query: 'zh' });
    expect(mentionQueryAt('（@zh', 4)).toEqual({ start: 1, query: 'zh' });
  });

  it('邮箱里的 @ 不算', () => {
    expect(mentionQueryAt('a@b.com', 7)).toBeNull();
  });

  it('名字后面已经跟了空格 / 标点就不再是「正在 @」', () => {
    expect(mentionQueryAt('@wang ', 6)).toBeNull();
    expect(mentionQueryAt('@wang，', 6)).toBeNull();
  });

  it('只看光标前面：光标停在 @ 之前不算', () => {
    expect(mentionQueryAt('@wang', 0)).toBeNull();
  });

  it('超过 32 个字符就不再当名字（那不是在 @ 人）', () => {
    expect(mentionQueryAt(`@${'a'.repeat(33)}`, 34)).toBeNull();
  });
});

describe('commentTextLength', () => {
  it('@账号 不算字数，空白也不算', () => {
    expect(commentTextLength('@zhangsan 你好')).toBe(2);
    expect(commentTextLength('@zhangsan @lisi')).toBe(0);
    expect(commentTextLength('@zhangsan')).toBe(0);
    expect(commentTextLength('你好 @zhangsan 这个问题已经处理了')).toBe(11);
  });

  it('多个 @、逗号后面的都去掉', () => {
    expect(commentTextLength('@a,@b 好')).toBe(2); // 只剩「,好」
    expect(commentTextLength('@zhangsan，收到')).toBe(3); // 只剩「，收到」
  });

  it('邮箱里的 @ 不算提及，照常算正文', () => {
    expect(commentTextLength('someone@corp.com')).toBe('someone@corp.com'.length);
  });
});
