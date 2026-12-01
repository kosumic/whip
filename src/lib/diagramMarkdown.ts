import { splitMarkdownDiagrams } from 'react-native-whip-ssh';

export type DiagramMarkdownPart =
  | { type: 'markdown'; content: string; start: number }
  | { type: 'mermaid' | 'svg'; content: string; source: string; start: number };

export function splitDiagramMarkdown(markdown: string): DiagramMarkdownPart[] {
  return JSON.parse(splitMarkdownDiagrams(markdown)) as DiagramMarkdownPart[];
}
