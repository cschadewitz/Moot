output "script_name" {
  description = "Name of the email relay Worker."
  value       = cloudflare_workers_script.relay.script_name
}

output "address" {
  description = "Address routed to the relay."
  value       = var.address
}
