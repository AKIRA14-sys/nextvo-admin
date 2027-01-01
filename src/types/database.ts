/**
 * Database row types for the shared storefront/Admin Supabase project.
 *
 * These were written by hand from the reviewed schema in supabase/admin-setup.sql and
 * the documented storefront tables. Prefer regenerating from a real project so drift
 * becomes a compile error instead of an empty table at runtime:
 *
 *   npx supabase gen types typescript \
 *     --project-id <project-ref> --schema public \
 *     > src/types/database.ts
 *
 * Keeping the row shapes here replaces four near-duplicate inline `type Order = ...`
 * declarations that had already diverged between dashboard, orders and payments.
 */

export type PublicationStatus = "draft" | "published" | "unpublished" | "unavailable";
export type OrderStatus =
  "awaiting_payment" | "pending" | "confirmed" | "processing" | "shipped" | "delivered" | "cancelled";
export type PaymentLedgerStatus = "pending" | "verified" | "failed" | "refunded";

export type Json = string | number | boolean | null | { [key: string]: Json | undefined } | Json[];

export type CategoryRow = {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  image_url: string | null;
  active: boolean;
  display_order: number;
};

export type SubcategoryRow = {
  id: string;
  category_id: string;
  slug: string;
  name: string;
  active: boolean;
  display_order: number;
};

export type ProblemSolvingSubcategoryRow = {
  id: string;
  slug: string;
  name: string;
  active: boolean;
  display_order: number;
  created_at: string;
  updated_at: string;
};

export type FulfilmentType = "in_stock" | "pre_order";

export type ProductRow = {
  id: string;
  category_id: string;
  subcategory_id: string | null;
  is_problem_solving: boolean;
  problem_solving_subcategory_id: string | null;
  slug: string;
  name: string;
  description: string | null;
  brand: string | null;
  price_ngn: number;
  compare_at_price_ngn: number | null;
  currency_code: string;
  image_url: string | null;
  stock_quantity: number;
  featured: boolean;
  is_new_arrival: boolean;
  active: boolean;
  fulfilment_type: FulfilmentType;
  is_preorder: boolean;
  preorder_enabled: boolean;
  preorder_delivery_min_days: number;
  preorder_delivery_max_days: number;
  preorder_message: string;
  attributes: Record<string, unknown>;
  search_terms: string[];
  created_at: string;
  updated_at?: string;
};

export type ProductImageRow = {
  id: string;
  product_id: string;
  image_url: string;
  alt_text: string | null;
  sort_order: number;
};

export type ProductVideoRow = {
  id: string;
  product_id: string;
  source_type: "url" | "upload";
  video_url: string | null;
  /** Admin-only private Storage path; never select this through the public view. */
  storage_path: string | null;
  poster_url: string | null;
  thumbnail_url: string | null;
  mime_type: "video/mp4" | "video/webm" | null;
  size_bytes: number | null;
  rights_confirmed: boolean;
  status: "draft" | "pending" | "approved" | "rejected";
  active: boolean;
  is_primary: boolean;
  sort_order: number;
  created_by: string | null;
  updated_by: string | null;
  approved_by: string | null;
  created_at: string;
  updated_at: string;
  approved_at: string | null;
};

export type PublicProductVideoRow = {
  id: string;
  product_id: string;
  product_slug: string;
  video_url: string | null;
  poster_url: string | null;
  thumbnail_url: string | null;
  mime_type: "video/mp4" | "video/webm" | null;
  is_primary: boolean;
  playback_url: string;
};

export type ProductVariantRow = {
  id: string;
  product_id: string;
  sku: string | null;
  label: string;
  options: Record<string, string>;
  price_ngn: number | null;
  stock_quantity: number;
  active: boolean;
  created_at?: string;
  updated_at?: string;
};

export type OrderRow = {
  id: string;
  user_id: string | null;
  tracking_code: string;
  customer_name: string;
  customer_email: string;
  customer_phone: string | null;
  delivery_address: string;
  /** The shared storefront schema uses delivery_city / delivery_state; there is no
   *  `city` or `state_region` column on orders (those belong to customer addresses). */
  delivery_city: string;
  delivery_state: string;
  delivery_note: string;
  status: string;
  /** Written by this admin and by the storefront's payment RPCs. Not proof of payment on
   *  its own — nextvo_verified_payments is. */
  payment_status: string;
  payment_plan: "pay_now" | "pay_on_delivery";
  subtotal_amount_ngn: number;
  shipping_fee_ngn: number;
  total_amount_ngn: number;
  commitment_fee_ngn: number;
  amount_paid_ngn: number;
  balance_due_ngn: number;
  balance_payment_token: string | null;
  delivery_pin: string;
  request_test_video: boolean;
  promo_free_delivery_applied: boolean;
  promo_gift_label: string;
  rider_name: string;
  rider_phone: string;
  shipping_zone_name: string;
  created_at: string;
  /** Admin-only CRM fields; null until an operator sets them. */
  admin_note: string | null;
  follow_up_at: string | null;
  order_items?: OrderItemRow[];
};

export type OrderItemRow = {
  id: string;
  order_id: string;
  product_name: string;
  quantity: number;
  unit_price_ngn: number;
  line_total_ngn: number;
};

export type CustomerAddressRow = {
  id: string;
  user_id: string;
  recipient_name: string;
  phone: string;
  address_line_1: string;
  address_line_2: string | null;
  city: string;
  state_region: string;
  postal_code: string | null;
  country_code: string;
  is_default: boolean;
};

export type AdminProductDetailsRow = {
  product_id: string;
  short_description: string;
  supplier_name: string;
  supplier_product_url: string;
  supplier_price: number | null;
  supplier_currency: string;
  local_sourcing_cost_ngn: number | null;
  preorder_supplier_cost_ngn: number | null;
  preorder_supplier_shipping_cost_ngn: number | null;
  preorder_total_supplier_cost_ngn: number;
  source_data: Record<string, unknown>;
  source_image_urls: Json[];
  status: PublicationStatus;
  updated_by: string | null;
  updated_at: string;
};

export type ProductAuditRow = {
  id: number;
  product_id: string;
  changed_by: string | null;
  price_before: number | null;
  price_after: number | null;
  compare_before: number | null;
  compare_after: number | null;
  status_before: string | null;
  status_after: string | null;
  source: string;
  changed_at: string;
};

export type ImportHistoryRow = {
  id: string;
  source_url: string;
  supplier_host: string;
  status: "retrieved" | "failed" | "saved";
  imported_title: string;
  error_summary: string;
  created_by: string | null;
  created_at: string;
};

export type InventoryHistoryRow = {
  id: string;
  product_id: string;
  variant_id: string | null;
  previous_quantity: number;
  change_quantity: number;
  new_quantity: number;
  reason: string;
  adjusted_by: string | null;
  created_at: string;
};

export type VerifiedPaymentRow = {
  id: string;
  provider: string;
  payment_reference: string;
  order_id: string;
  amount: number;
  currency_code: string;
  payment_method: string;
  status: PaymentLedgerStatus;
  created_at: string;
  verified_at: string | null;
  /** Set by an admin when investigating an amount mismatch. */
  admin_note: string | null;
};

export type StoreSettingRow = {
  key: string;
  value: Record<string, unknown>;
  updated_by: string | null;
  updated_at: string;
};

export type CustomerDirectoryRow = {
  id: string;
  email: string | null;
  full_name: string;
  phone: string;
  created_at: string;
};
