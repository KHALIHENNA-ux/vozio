-- Vozio - break the orders_sync <-> calls foreign key cycle.
--
-- 0002 gave calls.order_id -> orders_sync(id) and orders_sync.last_call_id ->
-- calls(id), both defaulting to NO ACTION. That makes the pair mutually
-- undeletable: removing a call is refused because an order references it, and
-- removing the order is refused because the call references it. Nothing in the
-- flow deletes rows, so normal operation never hit this - but it would have
-- blocked merchant offboarding and any "delete my data" request, which is not a
-- thing to discover under a GDPR deadline.
--
-- ON DELETE SET NULL on both sides: deleting either row is allowed and simply
-- clears the pointer on the other. Call logs deliberately survive their order
-- (they are the billing and audit record); the order keeps its history even if
-- a call row is pruned.

alter table orders_sync drop constraint if exists orders_sync_last_call_id_fkey;
alter table orders_sync
  add constraint orders_sync_last_call_id_fkey
  foreign key (last_call_id) references calls(id) on delete set null;

alter table calls drop constraint if exists calls_order_id_fkey;
alter table calls
  add constraint calls_order_id_fkey
  foreign key (order_id) references orders_sync(id) on delete set null;
