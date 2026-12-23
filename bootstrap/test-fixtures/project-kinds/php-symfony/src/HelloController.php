<?php

namespace App;

use Symfony\Component\HttpFoundation\Response;
use Symfony\Component\Routing\Attribute\Route;

class HelloController
{
    #[Route('/{any}', requirements: ['any' => '.*'])]
    public function __invoke(): Response
    {
        return new Response('sample php-symfony works in '.locale_get_display_language('en', 'en')."\n");
    }
}
