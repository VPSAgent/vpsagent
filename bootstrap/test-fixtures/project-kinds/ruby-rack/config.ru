require "pg"

run ->(_env) { [200, { "content-type" => "text/plain" }, ["sample ruby-rack works with libpq #{PG.library_version}\n"]] }
