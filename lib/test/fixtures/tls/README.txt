Synthetic self-signed TLS material for unit tests only.

The certificate and key in this folder are generated for a localhost test server and
are not used by the application, any deployment, or any real service. They are not a
secret. Tests use them to exercise certificate-fingerprint pinning and a custom CA.
