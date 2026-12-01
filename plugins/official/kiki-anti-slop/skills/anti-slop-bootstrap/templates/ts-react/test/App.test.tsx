import { equal } from 'node:assert/strict';
import { test } from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';

import { App } from '../src/App.tsx';

void test('App renders derived full name directly during render', () => {
  const html = renderToStaticMarkup(<App firstName="Ada" lastName="Lovelace" />);
  equal(html, '<main><h1>Ada Lovelace</h1></main>');
});
