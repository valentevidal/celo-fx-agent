export const onRequest = async (context: any) => {
  const url = new URL(context.request.url);
  if (
    url.hostname === 'admin.settleysend.com' &&
    (url.pathname === '/' || url.pathname === '/index.html')
  ) {
    url.pathname = '/admin';
    return Response.redirect(url.toString(), 302);
  }
  return context.next();
};
