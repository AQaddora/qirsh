# PHP (plain, Laravel, WooCommerce)

## Plain PHP

```php
function trongate_create_invoice(array $params): array {
    $ch = curl_init(rtrim(getenv('TRONGATE_URL'), '/') . '/api/v1/invoices');
    curl_setopt_array($ch, [
        CURLOPT_POST => true,
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_TIMEOUT => 15,
        CURLOPT_HTTPHEADER => ['Authorization: Bearer ' . getenv('TRONGATE_API_KEY'), 'Content-Type: application/json'],
        CURLOPT_POSTFIELDS => json_encode($params),
    ]);
    $body = curl_exec($ch);
    $status = curl_getinfo($ch, CURLINFO_HTTP_CODE);
    curl_close($ch);
    $data = json_decode($body, true);
    if ($status >= 400) throw new RuntimeException($data['error']['message'] ?? "TronGate HTTP $status");
    return $data;
}

function trongate_verify(string $raw, ?string $header, string $secret, int $tolerance = 300): bool {
    if (!$header) return false;
    parse_str(str_replace(',', '&', $header), $p);
    if (!isset($p['t'], $p['v1']) || !ctype_digit($p['t']) || abs(time() - (int)$p['t']) > $tolerance) return false;
    $expected = hash_hmac('sha256', $p['t'] . '.' . $raw, $secret);
    return hash_equals($expected, $p['v1']);
}

// webhook.php
$raw = file_get_contents('php://input');
if (!trongate_verify($raw, $_SERVER['HTTP_TRONGATE_SIGNATURE'] ?? null, getenv('TRONGATE_WEBHOOK_SECRET'))) {
    http_response_code(400); exit('invalid signature');
}
$event = json_decode($raw, true);
$inv = $event['data']['invoice'];
if ($event['type'] === 'invoice.paid' && $inv['order_id'] !== null) {
    $order = $pdo->prepare("SELECT total FROM orders WHERE id=?");
    $order->execute([$inv['order_id']]);
    $total = $order->fetchColumn();
    if ($total !== false) {
        // Compare integer cents; "49.9" and "49.90" are the same price.
        $covered = trongate_cents($inv['amount_paid'] ?? $inv['amount']) >= trongate_cents((string)$total);
        $stmt = $pdo->prepare("UPDATE orders SET status=?, tx_id=? WHERE id=? AND status NOT IN ('paid','needs_review')");
        $stmt->execute([$covered ? 'paid' : 'needs_review', $inv['tx_id'], $inv['order_id']]);
    }
}
http_response_code(200);

function trongate_cents(string $amount): int {
    [$whole, $frac] = array_pad(explode('.', $amount, 2), 2, '');
    return (int)$whole * 100 + (int)substr(str_pad($frac, 2, '0'), 0, 2);
}
```

## Laravel

- Put the helper in `app/Services/TronGate.php` using `Http::withToken(config('services.trongate.key'))->post(...)`.
- Webhook route in `routes/api.php` (no CSRF there) or add it to `VerifyCsrfToken::$except`.
- Read the raw body with `$request->getContent()` and the header with `$request->header('TronGate-Signature')`.
- Dispatch fulfilment to a queued job; keep the controller fast and idempotent.

## WooCommerce

Build a `WC_Payment_Gateway` subclass:
- `process_payment($order_id)`: call `trongate_create_invoice` with `amount => $order->get_total()`, `order_id => (string)$order_id`, `success_url => $this->get_return_url($order)`, `cancel_url => $order->get_cancel_order_url_raw()`; set the order `on-hold`; return `['result' => 'success', 'redirect' => $invoice['checkout_url']]`.
- Register a webhook endpoint with `add_action('woocommerce_api_trongate', ...)` (URL: `/?wc-api=trongate`), verify as above, then on `invoice.paid` compare `trongate_cents($inv['amount_paid'] ?? $inv['amount'])` with `trongate_cents($order->get_total())`. Call `$order->payment_complete($inv['tx_id'])` if it's covered (idempotent once paid), otherwise `$order->update_status('on-hold', 'USDT underpayment: review')`.
- Store currency must be USD (or convert before creating the invoice).
