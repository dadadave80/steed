/** What this build offers. With "trip" it is one trip: no server is called and the other shipment routes are not found. */
export const RELEASE: "shipments" | "trip" = "shipments";
/** Who plays trip 1. "hands": the visitor plays every trip and cheats on trip 1. "brief": the page plays trip 1. */
export const FIRST_ROUTE: "hands" | "brief" = "hands";
/** Our own finished sample shipment on Testnet, which Home links to in the full release. Its key is in the link on purpose. */
export const EXAMPLE_LINK: string | null =
  "/shipment/84e6a76a3b484de4162d3e24b368063979482d669926238fa559d4b9770d3a5b#s1.AY5PUhnXDlksBAYhFgOc2MiNneH3-_OYV4LHyfxWKtQwb1L7ZGuZ246xTlVXw87QTrnN1U8isfVq3CA3qn5Vo4wSRXz6I0i2FZyljXHy6Cbdfbw7bCQsh52Bt5FWJrvuOqSU9hzKxjTaZfmWpUCvHctOmopufm6_JqE4E1R4bZOGBzF2i5IdhNND1ZAz31S1oTCbvkSZxdIqA48kCCLoZeDAQhBihEuqQ8f8DVdIH9bOr42mVkjK4ZTHLPh5g5wo9wNICibtrESqRUiDgpGVNsdQszEY2CKuhfJ7pugsRBGOy9EmZkVQzAIzTK8lpvXXWe-6nXzyTMPRqCN3fuUc-yXBwMQtQTpUkmItvXiZ9B_xynmVgD9jaA8DqHwyfRlzQa8";
/**
 * Our own finished sample receipt that Home links to in the one-trip release: one of the four sample waybills we made on Testnet
 * with a script. Its companies, its box and its logger are made up, and the box was opened halfway. The link carries
 * the accepted proof and all six transactions, both refused lies among them.
 */
export const EXAMPLE_RECEIPT =
  "/waybill/dcfc0f8a4bde10587917ab67ab9cb85be943a333e4e75d71b0b69162064b4066#w1.EWUa3dqDhBfnl4_QnAkmL_QPk5jw0rYvDcXxG8q0x9kCEyVxZGEfHp9W5pVYrCdxIIUkbnP0m2gc2qGw7tU0gBgWYqT97NIMoQbRt6G4N7OtZFs1SxjhWp8K9rxKt3IFGpr0kF-c7w7LIzlnbCB4XsIZAC0cahS1aI3JPiFsVPUMOo5OkVLnVZcdx4_eZFzQijmRgyqaaYvkBHE5yxNtyictv5SKUUtS73E8rDgHvVQoAieLOS-j1_yNsx_IYEitLiSJsXzYVylBKWVgP2l4Jugd9rZYRWjhLBqbDKjIJMgAkvGy7DxX_QKU4e2GMEl8CNAaMN4OGZgBbTAJvBOS_y73GZ3Vv6NcK7vKcwqEu1WYGyZ30vBsnYlVuufYpiZKYfZjMYbVoE3cJ5bqQNz13QtoRq6LcUMn3p3-_SQwrNAs2ZlZ_-A1deA377JcGF6jyGB1EvUYmmjiUzxUpeqDCQ.lO-MYhPcoPDBSs0DLyM24rXY4RmqL0TU6zyL2U0iI89P3Lo-Z0rz7LOgDDVcngjquTR1-s5SoCvWFPvrG9w12VWh4SD81rSOkgLczzJPSkLPoAMxF_iA2s0PH3qZ8kxLpY3-LRbLS5Af40AOd6JyTkRZJkxQ7DZfnjDN1CLbP930HYf6kLgmLvE-mnyxm3kthERPpuI-A1crrUExh-W2tdz-Jv7K0lvHQJkAp5GBQmGHovC_hx4xovIZosYobF_d";
