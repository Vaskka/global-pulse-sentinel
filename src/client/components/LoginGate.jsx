import { useMemo, useState } from 'react';
import { GoogleAuthProvider, signInWithPopup } from 'firebase/auth';
import { AlertCircle, ExternalLink, Lock, LogOut, ShieldCheck } from 'lucide-react';

const POPUP_FALLBACK_CODES = new Set([
  'auth/popup-blocked',
  'auth/popup-closed-by-user',
  'auth/cancelled-popup-request',
  'auth/unauthorized-domain',
]);

function computeStandaloneUrl() {
  if (typeof window === 'undefined') return '';
  try {
    const url = new URL(window.location.href);
    if (url.hostname === '127.0.0.1') {
      url.hostname = 'localhost';
    }
    return url.toString();
  } catch {
    return window.location.href;
  }
}

function isEmbeddedFrame() {
  if (typeof window === 'undefined') return false;
  try {
    return window.self !== window.top;
  } catch {
    return true;
  }
}

function mapAuthErrorMessage(err) {
  const code = err?.code || '';
  if (code === 'auth/popup-blocked') {
    return '浏览器拦截了 Google 登录弹窗，请允许弹窗或点击下方链接在新标签页中打开并登录。';
  }
  if (code === 'auth/popup-closed-by-user') {
    return '登录窗口已关闭，尚未完成身份验证。如处于内嵌预览环境，请在新标签页中打开并登录。';
  }
  if (code === 'auth/cancelled-popup-request') {
    return '检测到重复的登录弹窗请求，请稍候重试或在新标签页中完成登录。';
  }
  if (code === 'auth/unauthorized-domain') {
    return '当前访问域名尚未完成登录白名单同步（首次生效可能需约 60 秒），请稍后刷新或使用已授权正式访问地址打开。';
  }
  if (code === 'auth/network-request-failed') {
    return '网络连接异常，未能连接至 Google 身份认证服务，请检查网络后重试。';
  }
  return err?.message || '身份验证未能完成，请稍后重试。';
}

export default function LoginGate({
  auth,
  user,
  ownerEmail,
  initializing,
  initError,
  onSignOut,
  onRetryInit,
}) {
  const [signingIn, setSigningIn] = useState(false);
  const [authError, setAuthError] = useState('');
  const [showStandaloneFallback, setShowStandaloneFallback] = useState(() => isEmbeddedFrame());

  const standaloneUrl = useMemo(() => computeStandaloneUrl(), []);
  const embedded = useMemo(() => isEmbeddedFrame(), []);

  const isUnauthorizedUser = Boolean(
    user &&
      (!user.emailVerified ||
        !user.email ||
        user.email.trim().toLowerCase() !== (ownerEmail || '').trim().toLowerCase())
  );

  async function handleGoogleSignIn() {
    setAuthError('');

    // Normalize 127.0.0.1 -> localhost BEFORE signInWithPopup
    const targetUrl = new URL(window.location.href);
    if (targetUrl.hostname === '127.0.0.1') {
      targetUrl.hostname = 'localhost';
      window.location.replace(targetUrl.toString());
      return;
    }

    if (!auth) {
      setAuthError('身份认证服务尚未初始化完成，请刷新页面后重试。');
      return;
    }

    setSigningIn(true);
    try {
      const provider = new GoogleAuthProvider();
      provider.setCustomParameters({ prompt: 'select_account' });
      await signInWithPopup(auth, provider);
    } catch (err) {
      const code = err?.code || '';
      if (POPUP_FALLBACK_CODES.has(code) || embedded) {
        setShowStandaloneFallback(true);
      }
      setAuthError(mapAuthErrorMessage(err));
    } finally {
      setSigningIn(false);
    }
  }

  return (
    <div className="min-h-screen bg-[#F7F5F0] text-[#0F172A] flex flex-col justify-between px-4 py-10 sm:px-6 lg:px-8">
      <div className="w-full max-w-xl mx-auto my-auto">
        <div className="mb-8 text-center">
          <p className="text-[11px] font-mono-tabular uppercase tracking-[0.22em] text-[#64748B] mb-2">
            GLOBAL PULSE SENTINEL · PRIVATE INTELLIGENCE BRIEFING
          </p>
          <h1 className="font-editorial text-3xl sm:text-4xl font-semibold text-[#0F172A] tracking-tight">
            全球情报哨兵
          </h1>
          <p className="mt-2.5 text-sm text-[#475569] leading-relaxed">
            7×24 全网高价值科技、地缘、宏观金融与基础科学监测终端
          </p>
        </div>

        <section
          aria-label="私有终端身份验证"
          className="editorial-sheet rounded-xl p-7 sm:p-9"
        >
          <div className="flex items-start gap-3.5 pb-6 border-b border-[#EAE6DF]">
            <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-[#F0EDE6] text-[#0F172A] border border-[#E4E0D8]">
              <Lock className="h-4 w-4" aria-hidden="true" />
            </div>
            <div>
              <h2 className="text-base font-semibold text-[#0F172A]">
                私有所有者访问校验
              </h2>
              <p className="mt-1 text-xs sm:text-sm text-[#475569] leading-relaxed">
                本控制台受单一所有者策略保护，仅授权邮箱验证通过后方可查阅实时情报流、智库简报、飞书配置与冷存归档。
              </p>
            </div>
          </div>

          <div className="pt-6 space-y-5">
            {initError && (
              <div
                role="alert"
                className="rounded-lg border border-rose-200 bg-rose-50/80 px-4 py-3.5 text-sm text-rose-900"
              >
                <div className="flex items-start gap-2.5">
                  <AlertCircle className="h-4 w-4 mt-0.5 shrink-0 text-rose-700" aria-hidden="true" />
                  <div className="space-y-2 flex-1">
                    <p className="font-medium">系统认证配置加载失败</p>
                    <p className="text-xs text-rose-800/90 leading-relaxed">{initError}</p>
                    {onRetryInit && (
                      <button
                        type="button"
                        onClick={onRetryInit}
                        className="inline-flex items-center rounded-md border border-rose-300 bg-white px-3 py-1.5 text-xs font-medium text-rose-900 hover:bg-rose-50 transition"
                      >
                        重新连接配置
                      </button>
                    )}
                  </div>
                </div>
              </div>
            )}

            {initializing && !initError && (
              <div className="py-6 text-center space-y-2">
                <div className="inline-block h-5 w-5 animate-spin rounded-full border-2 border-[#CBD5E1] border-t-[#0F172A]" />
                <p className="text-xs text-[#64748B]">正在校验安全会话状态…</p>
              </div>
            )}

            {!initializing && isUnauthorizedUser && (
              <div
                role="alert"
                className="rounded-lg border border-rose-200 bg-rose-50/90 p-5 space-y-4"
              >
                <div className="flex items-start gap-3">
                  <AlertCircle className="h-5 w-5 mt-0.5 shrink-0 text-rose-700" aria-hidden="true" />
                  <div className="space-y-1">
                    <p className="text-sm font-semibold text-rose-950">
                      访问被拒绝：非授权所有者账号
                    </p>
                    <p className="text-xs text-rose-900/90 leading-relaxed">
                      当前登录账号为{' '}
                      <span className="font-mono-tabular font-medium">
                        {user?.email || '未知账号'}
                      </span>
                      {user?.emailVerified === false ? '（邮箱未完成验证）' : ''}
                      。本私有终端仅允许指定所有者账号访问，不会加载任何情报或配置数据。
                    </p>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-3 pt-1">
                  <button
                    id="btn-unauthorized-signout"
                    type="button"
                    onClick={onSignOut}
                    className="inline-flex items-center gap-2 rounded-md bg-[#0F172A] px-4 py-2 text-xs font-medium text-white hover:bg-[#1E293B] transition cursor-pointer"
                  >
                    <LogOut className="h-3.5 w-3.5" aria-hidden="true" />
                    退出当前账号并切换
                  </button>
                </div>
              </div>
            )}

            {!initializing && !isUnauthorizedUser && !initError && (
              <>
                {authError && (
                  <div
                    role="alert"
                    className="rounded-lg border border-amber-200 bg-amber-50/90 px-4 py-3 text-xs text-amber-950 flex items-start gap-2.5 leading-relaxed"
                  >
                    <AlertCircle className="h-4 w-4 mt-0.5 shrink-0 text-amber-700" aria-hidden="true" />
                    <span>{authError}</span>
                  </div>
                )}

                <div className="flex flex-col items-stretch sm:items-center gap-3.5 pt-1">
                  <button
                    id="btn-google-signin"
                    type="button"
                    disabled={signingIn || !auth}
                    onClick={handleGoogleSignIn}
                    className="gsi-material-button w-full sm:w-auto sm:min-w-[260px]"
                  >
                    <svg
                      version="1.1"
                      xmlns="http://www.w3.org/2000/svg"
                      viewBox="0 0 48 48"
                      className="h-5 w-5 shrink-0"
                      aria-hidden="true"
                    >
                      <path
                        fill="#EA4335"
                        d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"
                      />
                      <path
                        fill="#4285F4"
                        d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"
                      />
                      <path
                        fill="#FBBC05"
                        d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"
                      />
                      <path
                        fill="#34A853"
                        d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l7.98 6.19C6.51 42.62 14.62 48 24 48z"
                      />
                    </svg>
                    <span>{signingIn ? '正在验证 Google 身份…' : '使用 Google 账号登录'}</span>
                  </button>

                  {showStandaloneFallback && standaloneUrl && (
                    <div className="w-full rounded-lg border border-[#E4E0D8] bg-[#F7F5F0] px-4 py-3 text-center space-y-2">
                      <p className="text-xs text-[#475569]">
                        {embedded
                          ? '检测到当前处于内嵌预览窗口，浏览器可能会阻止登录弹窗。'
                          : '如弹窗未能正常弹出，请在独立浏览器标签页中完成登录。'}
                      </p>
                      <a
                        id="link-standalone-login"
                        href={standaloneUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1.5 text-xs font-medium text-[#0F172A] underline underline-offset-4 hover:text-indigo-700 transition"
                      >
                        <span>在新标签页中打开并登录</span>
                        <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                      </a>
                    </div>
                  )}
                </div>
              </>
            )}

            <div className="pt-4 border-t border-[#EAE6DF] grid grid-cols-2 sm:grid-cols-4 gap-2 text-center">
              <div className="rounded-md bg-indigo-50/70 border border-indigo-200/60 py-1.5 px-2 text-[11px] font-medium text-indigo-900">
                科技与 AI
              </div>
              <div className="rounded-md bg-rose-50/70 border border-rose-200/60 py-1.5 px-2 text-[11px] font-medium text-rose-900">
                全球突发与地缘
              </div>
              <div className="rounded-md bg-amber-50/70 border border-amber-200/60 py-1.5 px-2 text-[11px] font-medium text-amber-900">
                宏观财经
              </div>
              <div className="rounded-md bg-violet-50/70 border border-violet-200/60 py-1.5 px-2 text-[11px] font-medium text-violet-900">
                基础科学突破
              </div>
            </div>
          </div>
        </section>
      </div>

      <footer className="mt-8 text-center text-[11px] text-[#64748B] flex items-center justify-center gap-1.5">
        <ShieldCheck className="h-3.5 w-3.5 text-[#475569]" aria-hidden="true" />
        <span>全天候多领域情报聚合 · 飞书双端简报推送 · Google Drive 100% 无损冷存</span>
      </footer>
    </div>
  );
}
