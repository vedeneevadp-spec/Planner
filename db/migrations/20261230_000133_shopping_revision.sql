-- NULL uses the item id until the first edit other than a favorite toggle.
alter table app.chaos_inbox_items add column shopping_revision uuid;
