// Cloudflare Pages Function: public storefront payment configuration.
export async function onRequestGet() {
  return Response.json({
    ok: true,
    verification: false,
    upiId: "topupvault@naviaxis",
    payeeName: "TopupVault"
  }, { headers: { "Cache-Control": "no-store" } });
}
