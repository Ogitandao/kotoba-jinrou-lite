// クライアント設定（ことば人狼 Lite）。
// 本家（人狼NIGHT）の設定注入パターンをコピーして独立させたもの。
// 配信時（Cloudflare Pages のビルド）は scripts/build-pages-config.mjs が
// 環境変数から client/kl-config.js を生成し、window.__KL_CONFIG__ として
// 注入する。ローカルでは kl-config.js が存在せず 404 になるが無害で、
// その場合は下のプレースホルダ（空）に落ちて「ダミーモード」で動く。
// 実値（Supabase の URL / publishable key）はリポジトリにコミットしない。
//
// 多重防御（セキュリティ修正バッチ4 / G10）：ビルド側でキー種別を検証して
// いるが、万一 secret / service-role キーが混入した設定が配信されても
// クライアントがそれを使わないよう、publishable / anon 以外は捨てる。
(function () {
  const rawKey = window.__KL_CONFIG__?.supabaseKey ?? '';
  const isPublishable = /^sb_publishable_[A-Za-z0-9_-]+$/.test(rawKey);
  let isAnonJwt = false;
  if (!isPublishable && rawKey.split('.').length === 3) {
    try {
      const payload = JSON.parse(
        atob(rawKey.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')),
      );
      isAnonJwt = payload?.role === 'anon';
    } catch {
      isAnonJwt = false;
    }
  }
  window.KL_CONFIG = {
    supabaseUrl: window.__KL_CONFIG__?.supabaseUrl ?? '',
    supabaseKey: isPublishable || isAnonJwt ? rawKey : '',
  };
})();
