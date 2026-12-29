/** What this build offers. With "trip" it is one trip: no server is called and the other shipment routes are not found. */
export const RELEASE: "shipments" | "trip" = "shipments";
/** Who plays trip 1. "hands": the visitor plays every trip and cheats on trip 1. "brief": the page plays trip 1. */
export const FIRST_ROUTE: "hands" | "brief" = "hands";
/** Our own finished sample shipment on Testnet, which Home links to. Its key is in the link on purpose. */
export const EXAMPLE_LINK: string | null =
  "/shipment/84e6a76a3b484de4162d3e24b368063979482d669926238fa559d4b9770d3a5b#s1.AY5PUhnXDlksBAYhFgOc2MiNneH3-_OYV4LHyfxWKtQwb1L7ZGuZ246xTlVXw87QTrnN1U8isfVq3CA3qn5Vo4wSRXz6I0i2FZyljXHy6Cbdfbw7bCQsh52Bt5FWJrvuOqSU9hzKxjTaZfmWpUCvHctOmopufm6_JqE4E1R4bZOGBzF2i5IdhNND1ZAz31S1oTCbvkSZxdIqA48kCCLoZeDAQhBihEuqQ8f8DVdIH9bOr42mVkjK4ZTHLPh5g5wo9wNICibtrESqRUiDgpGVNsdQszEY2CKuhfJ7pugsRBGOy9EmZkVQzAIzTK8lpvXXWe-6nXzyTMPRqCN3fuUc-yXBwMQtQTpUkmItvXiZ9B_xynmVgD9jaA8DqHwyfRlzQa8";
