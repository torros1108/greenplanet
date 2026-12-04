import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { adminCookie, isValidAdminSession } from "@/lib/adminAuth";
import { parseInventoryNumber } from "@/lib/adminOperations";
import { supabaseAdminRequest } from "@/lib/supabaseAdmin";

const validStatuses = ["draft", "live", "archived"];

async function requireAdmin() {
  const cookieStore = await cookies();
  const session = cookieStore.get(adminCookie())?.value;
  return isValidAdminSession(session);
}

export async function GET() {
  try {
    if (!(await requireAdmin())) {
      return NextResponse.json({ error: "Ikke logget ind" }, { status: 401 });
    }

    let products;
    try {
      products = await supabaseAdminRequest(
        "products?select=id,legacy_id,slug,title,brand,category,price,cost,stock,sku,variants,giftbox_eligible,status,image_url,updated_at&order=title.asc"
      );
    } catch {
      products = await supabaseAdminRequest(
        "products?select=id,legacy_id,slug,title,brand,category,price,cost,stock,sku,giftbox_eligible,status,image_url,updated_at&order=title.asc"
      );
    }

    return NextResponse.json({ products });
  } catch (error) {
    console.error(error);
    return NextResponse.json({ error: "Produkter kunne ikke hentes" }, { status: 500 });
  }
}

export async function PATCH(request: Request) {
  try {
    if (!(await requireAdmin())) {
      return NextResponse.json({ error: "Ikke logget ind" }, { status: 401 });
    }

    const payload = (await request.json()) as { id?: string; expectedUpdatedAt?: string; stock?: unknown; price?: unknown; cost?: unknown; status?: string; variantUpdates?: { id: string; stock?: unknown; price?: unknown }[] };
    if (!payload.id || !payload.expectedUpdatedAt) {
      return NextResponse.json({ error: "Produkt eller version mangler. Opdater siden." }, { status: 400 });
    }
    const filter = `id=eq.${encodeURIComponent(payload.id)}`;
    const [current] = await supabaseAdminRequest<Array<{ id: string; updated_at: string; variants?: Record<string, unknown>[] }>>(`products?${filter}&select=*`);
    if (!current) return NextResponse.json({ error: "Produkt findes ikke" }, { status: 404 });
    if (current.updated_at !== payload.expectedUpdatedAt) {
      return NextResponse.json({ error: "Produktet er ændret siden åbning. Opdater data før du gemmer igen." }, { status: 409 });
    }
    const update: Record<string, unknown> = {};
    for (const field of ["stock", "price", "cost"] as const) {
      if (payload[field] === undefined) continue;
      const value = parseInventoryNumber(payload[field], field === "stock");
      if (value === null) return NextResponse.json({ error: "Ugyldig pris eller lagerbeholdning" }, { status: 400 });
      update[field] = value;
    }
    if (payload.status !== undefined) {
      if (!validStatuses.includes(payload.status)) return NextResponse.json({ error: "Ugyldig produktstatus" }, { status: 400 });
      update.status = payload.status;
    }
    if (current.variants?.length && payload.stock !== undefined) {
      return NextResponse.json({ error: "Redigér variantlager i stedet for samlet lager" }, { status: 400 });
    }
    if (payload.variantUpdates !== undefined) {
      if (!Array.isArray(payload.variantUpdates) || !current.variants?.length) return NextResponse.json({ error: "Ugyldige varianter" }, { status: 400 });
      const variants = current.variants.map((variant) => ({ ...variant }));
      const seen = new Set<string>();
      let stockChanged = false;
      for (const change of payload.variantUpdates) {
        const variant = variants.find((item) => item.id === change.id);
        if (!variant || seen.has(change.id)) return NextResponse.json({ error: "Ukendt eller gentaget variant" }, { status: 400 });
        seen.add(change.id);
        for (const field of ["stock", "price"] as const) {
          if (change[field] === undefined) continue;
          const value = parseInventoryNumber(change[field], field === "stock");
          if (value === null) return NextResponse.json({ error: "Ugyldig variantpris eller lagerbeholdning" }, { status: 400 });
          variant[field] = value;
          if (field === "stock") stockChanged = true;
        }
      }
      update.variants = variants;
      if (stockChanged) {
        const totalStock = variants.filter((variant) => variant.status !== "archived").reduce((sum, variant) => sum + Number(variant.stock || 0), 0);
        if (parseInventoryNumber(totalStock, true) === null) return NextResponse.json({ error: "Samlet lager er ugyldigt" }, { status: 400 });
        update.stock = totalStock;
      }
    }
    if (!Object.keys(update).length) return NextResponse.json({ error: "Ingen ændringer" }, { status: 400 });
    const [product] = await supabaseAdminRequest<Array<Record<string, unknown>>>(`products?${filter}&updated_at=eq.${encodeURIComponent(payload.expectedUpdatedAt)}`, {
      method: "PATCH", body: JSON.stringify(update)
    });
    if (!product) return NextResponse.json({ error: "Produktet blev ændret. Opdater og prøv igen." }, { status: 409 });
    return NextResponse.json({ product });
  } catch (error) {
    console.error(error);
    return NextResponse.json({ error: "Produkt kunne ikke opdateres" }, { status: 500 });
  }
}
