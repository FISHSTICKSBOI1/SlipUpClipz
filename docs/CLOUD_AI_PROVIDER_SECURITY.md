# Cloud AI GPU provider security gates

Any GPU provider used for Cloud AI must pass all of the following gates before customer audio is processed:

1. Signed workload identity
2. Short-lived per-instance credentials
3. Instance binding
4. Host/operator confidentiality
5. Process-tree kill
6. GPU memory cleanup
7. Temporary data deletion
8. Cross-customer isolation
9. Network egress restrictions
10. Forced shutdown and verified retirement

The assessment against these gates is kept privately. The production GPU path stays disabled until all gates pass.
