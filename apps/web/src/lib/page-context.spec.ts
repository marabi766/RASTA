import { contextHref } from './page-context';

it('binds a path without filters only on request, using the acting context before the fragment', () => {
  const path = '/assets/AST-TEST#insurance-claims';
  const params = { ctx: 'other', cursor: '' };
  expect(contextHref('acting', path, params)).toBe(path);
  expect(contextHref('acting', path, params, { bindPath: true })).toBe(
    '/assets/AST-TEST?ctx=acting#insurance-claims',
  );
});
