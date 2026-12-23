require_relative "boot"
require "rails"
require "active_record/railtie"
require "active_storage/engine"
require "action_controller/railtie"
Bundler.require(*Rails.groups)

module Sample
  class Application < Rails::Application
    config.load_defaults 8.0
    config.active_storage.service = :local
  end
end
