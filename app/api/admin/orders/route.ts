import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import {reservationEnabled,reservationAttemptById} from "@/lib/reservationServer";
import {reservedAdminCancel} from "@/lib/reservationHttp";
import { adminCookie, isValidAdminSession } from "@/lib/adminAuth";
import { supabaseAdminRequest } from "@/lib/supabaseAdmin";

import { canUpdateOrderStatus, orderStatuses } from "@/lib/adminOperations";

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

    const orders = await supabaseAdminRequest("orders?select=*,order_lines(*)&order=created_at.desc");
    return NextResponse.json({ orders });
  } catch (error) {
    console.error(error);
    return NextResponse.json({ error: "Ordrer kunne ikke hentes" }, { status: 500 });
  }
}

export async function PATCH(request: Request) {
  try {
    if (!(await requireAdmin())) {
      return NextResponse.json({ error: "Ikke logget ind" }, { status: 401 });
    }

    const payload = (await request.json()) as { id?: string; status?: string };
    if (!payload.id || !payload.status || !orderStatuses.some((status) => status === payload.status)) {
      return NextResponse.json({ error: "Ugyldig ordrestatus" }, { status: 400 });
    }

    const filter = `id=eq.${encodeURIComponent(payload.id)}`;
    const [current] = await supabaseAdminRequest<Array<{ id: string; status: string }>>(`orders?${filter}&select=id,status`);
    if (!current) return NextResponse.json({ error: "Ordren findes ikke" }, { status: 404 });
    if (!canUpdateOrderStatus(current.status, payload.status)) {
      return NextResponse.json({ error: "Statusændringen er ikke tilladt. Betaling registreres via Stripe." }, { status: 409 });
    }
    if (reservationEnabled() && payload.status === "cancelled") {
      const attempt = await reservationAttemptById(payload.id);
      if (attempt) return reservedAdminCancel(payload.id,requireAdmin);
      return NextResponse.json({error:"Ældre betalingslink kræver manuel afklaring."},{status:409});
    }
    const [order] = await supabaseAdminRequest(`orders?${filter}&status=eq.${encodeURIComponent(current.status)}`, {
      method: "PATCH",
      body: JSON.stringify({ status: payload.status })
    }) as Array<{ id: string; status: string }>;
    if (!order) return NextResponse.json({ error: "Ordren er ændret. Opdater og prøv igen." }, { status: 409 });

    return NextResponse.json({ order });
  } catch (error) {
    console.error(error);
    return NextResponse.json({ error: "Ordrestatus kunne ikke opdateres" }, { status: 500 });
  }
}

export async function DELETE() {
  if (!(await requireAdmin())) return NextResponse.json({ error: "Ikke logget ind" }, { status: 401 });
  return NextResponse.json({ error: "Ordrer bevares i historikken. Annullér ubetalte ordrer i stedet." }, { status: 405 });
}
