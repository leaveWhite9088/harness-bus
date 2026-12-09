import { memo, type ComponentProps } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { copyText } from '@/components/ui/copy-button';
import { toast } from '@/components/ui/toast';
import { classifyMarkdownHref, transformMarkdownUrl } from '@/lib/links';

function MarkdownLink({ href, children, ...p }: ComponentProps<'a'> & { node?: unknown }) {
  const { node: _node, ...rest } = p;
  const link = classifyMarkdownHref(href);
  if (link.kind === 'external') {
    return (
      <a {...rest} href={link.href} target="_blank" rel="noreferrer noopener">
        {children}
      </a>
    );
  }
  if (link.kind === 'file') {
    return (
      <button
        type="button"
        className="md-file-link"
        title={`点击复制文件路径：${link.path}`}
        onClick={() => {
          void copyText(link.path).then((ok) => {
            toast(ok ? `已复制路径：${link.path}` : '复制路径失败');
          });
        }}
      >
        {children}
      </button>
    );
  }
  return <span className="text-ink-2">{children}</span>;
}

const MARKDOWN_COMPONENTS: Components = { a: MarkdownLink };

export const Markdown = memo(function Markdown({ text }: { text: string }) {
  return (
    <div className="md">
      <ReactMarkdown remarkPlugins={[remarkGfm]} urlTransform={transformMarkdownUrl} components={MARKDOWN_COMPONENTS}>
        {text}
      </ReactMarkdown>
    </div>
  );
});
