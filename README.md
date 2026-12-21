# guivit-oracle-retry

Temporary. Oracle Cloud often has no capacity for its Always Free Ampere A1 machines; this
repository's workflow asks for one every 90 seconds, day and night, until Oracle creates it, and
then turns itself off. It is deleted once GUIVIT's production server exists.

`launch.mjs` signs its requests to the Oracle API itself, with no dependencies. Its settings are the
repository's secrets; the logs carry no IP address and no Oracle identifier.
