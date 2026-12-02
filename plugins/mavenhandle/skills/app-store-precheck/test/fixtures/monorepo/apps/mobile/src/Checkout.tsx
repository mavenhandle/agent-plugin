import { useStripe } from '@stripe/stripe-react-native';

// Pays for a delivery order (physical goods) with the payment sheet.
export function useCheckout() {
  const { initPaymentSheet, presentPaymentSheet } = useStripe();
  return { initPaymentSheet, presentPaymentSheet };
}
