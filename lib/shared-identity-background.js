// Headed named identities stay alive while AppKit controls whether they are
// visible. This keeps agent tabs and form state intact for explicit handoff.
export async function launchWithVisibility({ profilePath, headed = false, launch, createBackgroundVisibility }) {
  if (!createBackgroundVisibility) {
    const context = await launch({ headed });
    context.sharedIdentityVisibility = null;
    context.sharedIdentityHeaded = headed;
    return context;
  }

  const visibility = createBackgroundVisibility(profilePath);
  await visibility.prepare?.();
  let context;
  try {
    context = await launch({ headed: true, visibility });
    await visibility.attach(context);
    if (headed) {
      const page = context.pages().find(page => !page.isClosed()) || await context.newPage();
      await visibility.open(page);
    }
    context.sharedIdentityVisibility = visibility;
    return context;
  } catch (error) {
    let closed = false;
    context?.once?.('close', () => { closed = true; });
    try { await context?.close(); }
    catch (closeError) {
      error.closeError = closeError;
      if (!closed) error.profileOwnershipUnconfirmed = true;
    }
    await Promise.resolve(visibility.close?.()).catch(() => {});
    throw error;
  }
}
