import { parse, type XmlAST } from 'react-native-svg';
import { inlineStyles } from 'react-native-svg/css';

test('applies SVG styles by class, child, and attribute selectors with ID precedence', () => {
  parse(`<svg>
    <style>
      g > rect.accent { fill: red; }
      rect[role="button"] { stroke: blue; }
      #selected { fill: green; }
    </style>
    <g>
      <rect id="selected" class="accent" role="button" />
      <rect class="accent" />
      <circle />
    </g>
  </svg>`, root => {
    const document = inlineStyles(root) || root;
    const group = document.children.find(child => typeof child === 'object' && child.tag === 'g') as XmlAST;
    const [selected, accent, circle] = group.children as XmlAST[];
    expect(selected.props.style).toEqual({ fill: 'green', stroke: 'blue' });
    expect(accent.props.style).toEqual({ fill: 'red' });
    expect(circle.props.style).toBeUndefined();
    return document;
  });
});
