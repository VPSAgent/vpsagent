class HomeController < ApplicationController
  def show
    Visit.create!
    render inline: "<title>sample ruby-rails works</title><%= stylesheet_link_tag 'application' %><%= Visit.count %> visits"
  end
end
